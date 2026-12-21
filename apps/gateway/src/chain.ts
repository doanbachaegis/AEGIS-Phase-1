import { Buffer } from "node:buffer";
import {
  Address,
  Client,
  Errors,
  Keypair,
  Operation,
  ReasonCode,
  TransactionBuilder,
  Verdict,
  contract,
  rpc,
  scValToNative,
  xdr,
  type Decision,
} from "@aegis/bindings";
import { toHex } from "@aegis/canonical";
import type { AgentSigner } from "./agentSigner.js";
import { asContractFailure, type ContractFailure } from "./contractErrors.js";
import { KeyedMutex } from "./mutex.js";
import { readAllowance, type AllowanceState } from "./expiry.js";

/**
 * Everything that touches Soroban RPC.
 *
 * Two rules hold across this file:
 *
 * 1. **Never `simulate: false`.** Simulation is not an optimization here — it is
 *    what produces the auth entries the agent has to sign and the resource fee
 *    the envelope has to carry. Skipping it leaves an unsignable, unfundable
 *    transaction.
 * 2. **Never hardcode which address signs.** The signing loop iterates
 *    `tx.needsNonInvokerSigningBy()` against a signer map keyed by address, so
 *    it stays correct whichever credentials the RPC's simulation returns —
 *    including the day the network starts emitting v2 address credentials for
 *    the source account as well.
 */

/** A `Decision` with its Buffers rendered as hex. `amount` stays a bigint. */
export interface ChainDecision {
  decisionId: string;
  intentHash: string;
  agent: string;
  serviceId: string;
  asset: string;
  amount: bigint;
  policyVersion: number;
  verdict: Verdict;
  reasonCode: ReasonCode;
  originalReasonCode: ReasonCode;
  resolvedPolicyVersion: number | undefined;
  ledgerSeq: number;
  /** The account `settle()` will pay, bound on chain. `undefined` only on a Rejected decision. */
  destination: string | undefined;
  resolved: boolean;
  settled: boolean;
}

/** One entry of the transaction's `auth` vector, as `prepareAuthorize` hands it out. */
export interface PreparedAuthEntry {
  /** base64 `SorobanAuthorizationEntry` */
  xdr: string;
  /** The address that must sign it, or `null` for the source-account entry nobody signs. */
  address: string | null;
}

export type PreparedAuthorize =
  /** The intent was decided before: the contract answered from storage, nothing to sign. */
  | { kind: "decided"; decision: ChainDecision }
  | {
      kind: "needs_signature";
      /** What the contract WILL record, from the simulation. Not on chain yet. */
      preview: ChainDecision;
      authEntries: PreparedAuthEntry[];
      latestLedger: number;
      /** Suggested `validUntilLedgerSeq` for the agent's signature. */
      validUntilLedger: number;
    };

/** A signed submission the gateway refuses before it reaches the network. */
export class SubmissionRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SubmissionRejectedError";
  }
}

/** Ledgers an agent signature stays valid for by default: ~5 minutes at ~5s a ledger. */
export const SIGNATURE_VALIDITY_LEDGERS = 60;

export interface ChainPolicy {
  agent: string;
  allowedAsset: string;
  allowedServices: string[];
  approvalThreshold: bigint;
  cumulativeWindowCap: bigint;
  perIntentCap: bigint;
  windowSeconds: bigint;
  status: number;
  version: number;
}

export interface SubmissionHooks {
  /** Fired as soon as the simulation has produced a verdict, before submission. */
  onVerdict?(decision: ChainDecision): void;
  /**
   * Fired with the transaction hash the instant the network accepts the
   * submission — BEFORE the confirmation wait. If the process dies or the
   * response is lost during the ~5s ledger close, this hash is the only way to
   * find out what happened, and it has to be recorded before the risk window,
   * not after it.
   */
  onSubmitted?(txHash: string): void;
  /** Fired once the transaction is in a closed ledger. */
  onFinality?(txHash: string, ledgerSeq: number): void;
}

export interface SubmissionResult {
  decision: ChainDecision;
  txHash: string | undefined;
  ledgerSeq: number | undefined;
  /** False when the call was a pure read and no envelope was submitted. */
  submitted: boolean;
}

/** A contract `Error`. Distinct from a Rejected verdict, which is a success. */
export class ContractCallError extends Error {
  constructor(readonly failure: ContractFailure) {
    super(`${failure.name} (#${failure.code})`);
    this.name = "ContractCallError";
  }
}

/** Anything else: RPC down, simulation blew up, transaction failed on ledger. */
export class ChainUnavailableError extends Error {
  constructor(
    message: string,
    /** The unparsed text. §6.1 D2 asks for the raw simulation error, verbatim. */
    readonly raw: string,
  ) {
    super(message);
    this.name = "ChainUnavailableError";
  }
}

const raw = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));

function rethrow(e: unknown): never {
  // Already classified — re-wrapping would flatten a mapped contract Error into
  // a generic 502, because `ContractCallError.message` is "Name (#N)" and does
  // not match the `Error(Contract, #N)` pattern.
  if (e instanceof ContractCallError || e instanceof ChainUnavailableError) throw e;
  const failure = asContractFailure(e);
  if (failure) throw new ContractCallError(failure);
  throw new ChainUnavailableError(e instanceof Error ? e.message : String(e), raw(e));
}

export function normalizeDecision(d: Decision): ChainDecision {
  return {
    decisionId: toHex(new Uint8Array(d.decision_id)),
    intentHash: toHex(new Uint8Array(d.intent_hash)),
    agent: d.agent,
    serviceId: d.service_id,
    asset: d.asset,
    amount: d.amount,
    policyVersion: d.policy_version,
    verdict: d.verdict,
    reasonCode: d.reason_code,
    originalReasonCode: d.original_reason_code,
    resolvedPolicyVersion: d.resolved_policy_version ?? undefined,
    ledgerSeq: d.ledger_seq,
    destination: d.destination ?? undefined,
    resolved: d.resolved,
    settled: d.settled,
  };
}

export interface AuthorizeInput {
  intentHash: Uint8Array;
  agentAddress: string;
  serviceId: string;
  /** the asset's SAC address, NOT the `"CODE:ISSUER"` string */
  assetSac: string;
  amount: bigint;
}

export interface AegisChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  caller: Keypair;
  owner: Keypair | undefined;
  agentSigner: AgentSigner;
  txTimeoutSeconds: number;
}

export class AegisChain {
  private readonly mutex = new KeyedMutex();
  private readonly callerSigner: contract.KeypairSigner;
  private readonly ownerSigner: contract.KeypairSigner | undefined;

  constructor(private readonly opts: AegisChainOptions) {
    this.callerSigner = new contract.KeypairSigner(opts.caller, opts.networkPassphrase);
    this.ownerSigner = opts.owner
      ? new contract.KeypairSigner(opts.owner, opts.networkPassphrase)
      : undefined;
  }

  /**
   * `timeoutInSeconds` is a METHOD option, not a client option: it sets the
   * transaction's time bounds AND how long `SentTransaction` waits for the
   * ledger to close. Both belong to the individual call.
   */
  private get methodOptions(): contract.MethodOptions {
    return { timeoutInSeconds: this.opts.txTimeoutSeconds };
  }

  get callerAddress(): string {
    return this.opts.caller.publicKey();
  }

  /** Whether this process holds ANY agent key. False in a Phase 2 deployment. */
  get holdsAgentKeys(): boolean {
    return (this.opts.agentSigner as { addresses?: string[] }).addresses?.length !== 0;
  }

  /** Whether this process holds the agent's key (the Phase 1 single-call path). */
  canSignFor(agentAddress: string): boolean {
    return this.opts.agentSigner.canSign(agentAddress);
  }

  get ownerAddress(): string | undefined {
    return this.opts.owner?.publicKey();
  }

  /** A read-only client. No signer: views are simulated and never submitted. */
  private readClient(): Client {
    return new Client({
      contractId: this.opts.contractId,
      networkPassphrase: this.opts.networkPassphrase,
      rpcUrl: this.opts.rpcUrl,
      publicKey: this.callerAddress,
      errorTypes: Errors,
    });
  }

  private writeClient(signer: contract.KeypairSigner): Client {
    return new Client({
      contractId: this.opts.contractId,
      networkPassphrase: this.opts.networkPassphrase,
      rpcUrl: this.opts.rpcUrl,
      publicKey: signer.address,
      signTransaction: signer,
      // The caller's own auth-entry signer, in case simulation returns ADDRESS
      // credentials for the source account rather than SOURCE_ACCOUNT ones.
      signAuthEntry: signer,
      errorTypes: Errors,
    });
  }

  /**
   * `authorize(caller, intent_hash, agent, service_id, asset, amount)`.
   *
   * A `Rejected` verdict is NOT an error here — it is a governance decision the
   * contract recorded, and it comes back through the success path.
   */
  async authorize(input: AuthorizeInput, hooks: SubmissionHooks = {}): Promise<SubmissionResult> {
    const client = this.writeClient(this.callerSigner);
    return this.submit(
      () =>
        client.authorize({
          caller: this.callerAddress,
          intent_hash: Buffer.from(input.intentHash),
          agent: input.agentAddress,
          service_id: input.serviceId,
          asset: input.assetSac,
          amount: input.amount,
        }, this.methodOptions),
      this.callerSigner,
      hooks,
    );
  }

  /**
   * Phase 2, round trip 1 of 2: simulate `authorize` and hand back the auth entries.
   *
   * Nothing is signed or submitted. The agent signs the entry addressed to it with
   * its OWN key (`authorizeEntry` in any Stellar SDK) and returns the vector to
   * `submitSignedAuthorize`. The gateway never sees the agent's secret, which is
   * what DECISIONS.md #10 said Phase 1 could not deliver.
   */
  async prepareAuthorize(input: AuthorizeInput): Promise<PreparedAuthorize> {
    let tx: contract.AssembledTransaction<contract.Result<Decision>>;
    try {
      tx = await this.readClient().authorize(
        {
          caller: this.callerAddress,
          intent_hash: Buffer.from(input.intentHash),
          agent: input.agentAddress,
          service_id: input.serviceId,
          asset: input.assetSac,
          amount: input.amount,
        },
        this.methodOptions,
      );
    } catch (e) {
      rethrow(e);
    }
    useAbiErrorNames(tx);
    assertSimulationOk(tx);
    let preview: ChainDecision;
    try {
      preview = normalizeDecision(unwrap(tx.result));
    } catch (e) {
      rethrow(e);
    }
    if (tx.isReadCall) return { kind: "decided", decision: preview };

    const simulation = tx.simulation as rpc.Api.SimulateTransactionSuccessResponse;
    const entries = simulation.result?.auth ?? [];
    const latestLedger = simulation.latestLedger;
    return {
      kind: "needs_signature",
      preview,
      authEntries: entries.map((entry) => ({
        xdr: entry.toXDR("base64"),
        address: credentialAddress(entry),
      })),
      latestLedger,
      validUntilLedger: latestLedger + SIGNATURE_VALIDITY_LEDGERS,
    };
  }

  /**
   * Phase 2, round trip 2 of 2: submit `authorize` carrying the agent's own signature.
   *
   * The call is REBUILT from the signed invocation itself rather than from anything
   * the gateway remembers, so `/submit` is stateless and cannot be steered into a
   * different call than the one the agent signed: the host function IS the root
   * invocation of the signed entry. The gateway adds only what is its own: the
   * transaction envelope, its sequence number and its signature as `caller`.
   *
   * It is re-simulated with the signed entries in place, because the footprint has
   * to cover the agent's nonce and the signature check adds to the resource cost.
   */
  async submitSignedAuthorize(
    signedEntriesB64: string[],
    expectedIntentHashHex: string,
    hooks: SubmissionHooks = {},
  ): Promise<SubmissionResult> {
    const entries = signedEntriesB64.map((b64, i) => {
      try {
        return xdr.SorobanAuthorizationEntry.fromXDR(b64, "base64");
      } catch {
        throw new SubmissionRejectedError("malformed_auth_entry", `auth_entries[${i}] is not a SorobanAuthorizationEntry`);
      }
    });
    const invoke = this.checkSignedAuthorize(entries, expectedIntentHashHex);

    return this.mutex.run(this.callerAddress, async () => {
      let txHash: string | undefined;
      try {
        const server = new rpc.Server(this.opts.rpcUrl, {
          allowHttp: this.opts.rpcUrl.startsWith("http://"),
        });
        const source = await server.getAccount(this.callerAddress);
        const built = new TransactionBuilder(source, {
          fee: "1000000",
          networkPassphrase: this.opts.networkPassphrase,
        })
          .addOperation(
            Operation.invokeHostFunction({
              func: xdr.HostFunction.hostFunctionTypeInvokeContract(invoke),
              auth: entries,
            }),
          )
          .setTimeout(this.opts.txTimeoutSeconds)
          .build();

        const simulation = await server.simulateTransaction(built);
        if (rpc.Api.isSimulationError(simulation)) {
          const failure = asContractFailure(new Error(simulation.error));
          if (failure) throw new ContractCallError({ ...failure, raw: simulation.error });
          if (/Error\(Auth,/.test(simulation.error)) {
            // The agent's signature did not verify. That is the client's to fix,
            // most often an agent account that does not exist on this network.
            throw new SubmissionRejectedError(
              "agent_auth_failed",
              "the agent's authorization did not verify on chain: the agent's account must exist on this " +
                "network (fund it) and its own key must sign the entry from /prepare, before validUntilLedger. " +
                `Host said: ${simulation.error.split("\n")[0]}`,
            );
          }
          throw new ChainUnavailableError(`simulation failed: ${simulation.error}`, simulation.error);
        }
        const retval = simulation.result?.retval;
        if (retval) hooks.onVerdict?.(normalizeDecision(scValToNative(retval) as Decision));

        const prepared = rpc.assembleTransaction(built, simulation).build();
        prepared.sign(this.opts.caller);
        const sent = await server.sendTransaction(prepared);
        if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
          throw new ChainUnavailableError(
            `sendTransaction answered ${sent.status}`,
            sent.errorResult?.toXDR("base64") ?? sent.status,
          );
        }
        txHash = sent.hash;
        hooks.onSubmitted?.(sent.hash);

        const final = await server.pollTransaction(sent.hash, {
          attempts: Math.max(10, this.opts.txTimeoutSeconds),
          sleepStrategy: () => 1_000,
        });
        if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
          throw new ChainUnavailableError(
            `transaction ${sent.hash} ended ${final.status}`,
            final.status === rpc.Api.GetTransactionStatus.FAILED
              ? final.resultXdr.toXDR("base64")
              : final.status,
          );
        }
        if (!final.returnValue) {
          throw new ChainUnavailableError(`transaction ${sent.hash} has no return value`, "no returnValue");
        }
        const decision = normalizeDecision(scValToNative(final.returnValue) as Decision);
        hooks.onFinality?.(sent.hash, final.ledger);
        return { decision, txHash: sent.hash, ledgerSeq: final.ledger, submitted: true };
      } catch (e) {
        if (
          e instanceof ContractCallError ||
          e instanceof ChainUnavailableError ||
          e instanceof SubmissionRejectedError
        ) {
          throw e;
        }
        const failure = asContractFailure(e);
        if (failure) throw new ContractCallError(failure);
        throw new ChainUnavailableError(
          txHash
            ? `submitted as ${txHash} but the result was not observed: ${e instanceof Error ? e.message : String(e)}`
            : e instanceof Error
              ? e.message
              : String(e),
          raw(e),
        );
      }
    });
  }

  /**
   * Refuse anything that is not exactly `authorize(<this gateway's caller>, <the
   * expected intent hash>, ...)` on this contract, signed by every address entry.
   * Returns the invocation to rebuild the host function from.
   */
  private checkSignedAuthorize(
    entries: xdr.SorobanAuthorizationEntry[],
    expectedIntentHashHex: string,
  ): xdr.InvokeContractArgs {
    const addressEntries = entries.filter(
      (e) => e.credentials().switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddress(),
    );
    if (addressEntries.length === 0) {
      throw new SubmissionRejectedError("agent_signature_missing", "no address-credential auth entry: the agent has not signed");
    }
    let invoke: xdr.InvokeContractArgs | undefined;
    for (const entry of entries) {
      const fn = entry.rootInvocation().function();
      if (fn.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()) {
        throw new SubmissionRejectedError("wrong_invocation", "an auth entry authorizes something other than a contract call");
      }
      const args = fn.contractFn();
      const contractId = Address.fromScAddress(args.contractAddress()).toString();
      if (contractId !== this.opts.contractId) {
        throw new SubmissionRejectedError("wrong_contract", `auth entry is for ${contractId}, not ${this.opts.contractId}`);
      }
      if (args.functionName().toString() !== "authorize") {
        throw new SubmissionRejectedError("wrong_invocation", `auth entry authorizes ${args.functionName().toString()}, not authorize`);
      }
      if (invoke && invoke.toXDR("base64") !== args.toXDR("base64")) {
        throw new SubmissionRejectedError("wrong_invocation", "auth entries disagree about the call they authorize");
      }
      invoke = args;
    }
    const callArgs = invoke!.args();
    if (callArgs.length !== 6) {
      throw new SubmissionRejectedError("wrong_invocation", `authorize takes 6 arguments, the entry carries ${callArgs.length}`);
    }
    const caller = Address.fromScVal(callArgs[0]!).toString();
    if (caller !== this.callerAddress) {
      throw new SubmissionRejectedError("wrong_caller", `the signed call names caller ${caller}; this gateway submits as ${this.callerAddress}`);
    }
    const intentHash = Buffer.from(callArgs[1]!.bytes()).toString("hex");
    if (intentHash !== expectedIntentHashHex) {
      throw new SubmissionRejectedError("intent_hash_mismatch", `the signed call carries intent_hash ${intentHash}, not ${expectedIntentHashHex}`);
    }
    for (const entry of addressEntries) {
      const sig = entry.credentials().address().signature();
      if (sig.switch() === xdr.ScValType.scvVoid()) {
        throw new SubmissionRejectedError(
          "agent_signature_missing",
          `the auth entry for ${credentialAddress(entry)} is unsigned`,
        );
      }
    }
    return invoke!;
  }

  /**
   * The treasury the contract pays from and its allowance to this contract. When
   * the allowance lapses or runs out, every settle() fails: see ./expiry.ts.
   */
  async settlementHealth(sac: string): Promise<{ treasury: string | undefined; allowance: AllowanceState | undefined }> {
    const tx = await this.readClient().get_treasury();
    const treasury = tx.result ?? undefined;
    if (!treasury) return { treasury: undefined, allowance: undefined };
    const server = new rpc.Server(this.opts.rpcUrl, { allowHttp: this.opts.rpcUrl.startsWith("http://") });
    return { treasury, allowance: await readAllowance(server, sac, treasury, this.opts.contractId) };
  }

  /** The destination the contract has bound to `serviceId`, if any. */
  async getService(serviceId: string): Promise<string | undefined> {
    try {
      const tx = await this.readClient().get_service({ service_id: serviceId });
      return tx.result ?? undefined;
    } catch (e) {
      rethrow(e);
    }
  }

  /**
   * `resolve(decision_id, approve)`. **owner-only on chain** — it goes through
   * `require_owner`, not `require_caller`, so the operator key cannot stand in
   * for it however the gateway is configured.
   */
  async resolve(
    decisionIdHex: string,
    approve: boolean,
    hooks: SubmissionHooks = {},
  ): Promise<SubmissionResult> {
    const signer = this.ownerSigner;
    if (!signer) {
      throw new ChainUnavailableError(
        "resolve() is owner-only on chain and OWNER_SECRET is not configured",
        "OWNER_SECRET missing",
      );
    }
    const client = this.writeClient(signer);
    return this.submit(
      () =>
        client.resolve({
          decision_id: Buffer.from(decisionIdHex, "hex"),
          approve,
        }, this.methodOptions),
      signer,
      hooks,
    );
  }

  async getDecision(decisionIdHex: string): Promise<ChainDecision> {
    try {
      const tx = await this.readClient().get_decision({
        decision_id: Buffer.from(decisionIdHex, "hex"),
      });
      useAbiErrorNames(tx);
      assertSimulationOk(tx);
      return normalizeDecision(unwrap(tx.result));
    } catch (e) {
      rethrow(e);
    }
  }

  async decisionByIntent(intentHashHex: string): Promise<ChainDecision> {
    try {
      const tx = await this.readClient().decision_by_intent({
        intent_hash: Buffer.from(intentHashHex, "hex"),
      });
      useAbiErrorNames(tx);
      assertSimulationOk(tx);
      return normalizeDecision(unwrap(tx.result));
    } catch (e) {
      rethrow(e);
    }
  }

  /**
   * `register_agent(policy)`, owner-only on chain. Phase 2 pilot enrollment
   * (./enroll.ts) is the only caller; it decides the policy, never the client.
   */
  async registerAgent(policy: ChainPolicy): Promise<{ version: number; txHash: string | undefined }> {
    const signer = this.ownerSigner;
    const owner = this.ownerAddress;
    if (!signer || !owner) {
      throw new ChainUnavailableError(
        "register_agent() is owner-only on chain and OWNER_SECRET is not configured",
        "OWNER_SECRET missing",
      );
    }
    return this.mutex.run(signer.address, async () => {
      let txHash: string | undefined;
      try {
        const tx = await this.writeClient(signer).register_agent(
          {
            policy: {
              agent: policy.agent,
              owner,
              allowed_asset: policy.allowedAsset,
              allowed_services: policy.allowedServices,
              approval_threshold: policy.approvalThreshold,
              cumulative_window_cap: policy.cumulativeWindowCap,
              per_intent_cap: policy.perIntentCap,
              window_seconds: policy.windowSeconds,
              status: policy.status,
              version: policy.version,
            },
          },
          this.methodOptions,
        );
        useAbiErrorNames(tx);
        assertSimulationOk(tx);
        const watcher = new (class extends contract.Watcher {
          override onSubmitted(response?: { hash?: string }): void {
            if (response?.hash) txHash = response.hash;
          }
          override onProgress(): void {}
        })();
        const sent = await tx.signAndSend({ watcher });
        return { version: unwrap(sent.result), txHash };
      } catch (e) {
        if (e instanceof ContractCallError) throw e;
        const failure = asContractFailure(e);
        if (failure) throw new ContractCallError(failure);
        throw new ChainUnavailableError(e instanceof Error ? e.message : String(e), raw(e));
      }
    });
  }

  async getPolicy(agentAddress: string): Promise<ChainPolicy> {
    try {
      const tx = await this.readClient().get_policy({ agent: agentAddress });
      useAbiErrorNames(tx);
      assertSimulationOk(tx);
      const p = unwrap(tx.result);
      return {
        agent: p.agent,
        allowedAsset: p.allowed_asset,
        allowedServices: [...p.allowed_services],
        approvalThreshold: p.approval_threshold,
        cumulativeWindowCap: p.cumulative_window_cap,
        perIntentCap: p.per_intent_cap,
        windowSeconds: p.window_seconds,
        status: p.status,
        version: p.version,
      };
    } catch (e) {
      rethrow(e);
    }
  }

  /**
   * Build -> simulate -> collect every required auth signature -> submit.
   *
   * Serialized on the source account: see `KeyedMutex`. The lock is taken around
   * the whole build/submit, because the sequence number is read during `build`
   * and consumed at `send`.
   */
  private async submit(
    build: () => Promise<contract.AssembledTransaction<contract.Result<Decision>>>,
    signer: contract.KeypairSigner,
    hooks: SubmissionHooks,
  ): Promise<SubmissionResult> {
    return this.mutex.run(signer.address, async () => {
      let tx: contract.AssembledTransaction<contract.Result<Decision>>;
      try {
        // No `simulate: false`. The simulation is what produces the auth entries
        // and the resource fee.
        tx = await build();
      } catch (e) {
        rethrow(e);
      }

      useAbiErrorNames(tx);
      // A contract Error surfaces here, from the RPC's own words, before any
      // signing or submission happens.
      assertSimulationOk(tx);

      // The verdict is already knowable from the simulation. Report it now, so
      // the POST-to-verdict timing measures the decision rather than the ledger.
      let simulated: ChainDecision;
      try {
        simulated = normalizeDecision(unwrap(tx.result));
      } catch (e) {
        rethrow(e);
      }
      hooks.onVerdict?.(simulated);

      if (tx.isReadCall) {
        // Nothing to write: the contract answered entirely from storage. Do not
        // burn a sequence number and a fee to re-learn what we already have.
        return { decision: simulated, txHash: undefined, ledgerSeq: undefined, submitted: false };
      }

      await this.signAllAuthEntries(tx, signer);

      let txHash: string | undefined;
      const watcher = new (class extends contract.Watcher {
        override onSubmitted(response?: { hash?: string }): void {
          // Captured BEFORE the confirmation wait — see SubmissionHooks.
          if (response?.hash) {
            txHash = response.hash;
            hooks.onSubmitted?.(response.hash);
          }
        }
        override onProgress(): void {}
      })();

      try {
        const sent = await tx.signAndSend({ watcher });
        const decision = normalizeDecision(unwrap(sent.result));
        // `ledger` only exists on a transaction the RPC actually found; a
        // NOT_FOUND response carries no ledger, so narrow before reading it.
        const response = sent.getTransactionResponse;
        const ledgerSeq =
          response && response.status !== rpc.Api.GetTransactionStatus.NOT_FOUND
            ? response.ledger
            : undefined;
        if (txHash && ledgerSeq !== undefined) hooks.onFinality?.(txHash, ledgerSeq);
        return { decision, txHash, ledgerSeq, submitted: true };
      } catch (e) {
        if (e instanceof ContractCallError) throw e;
        const failure = asContractFailure(e);
        if (failure) throw new ContractCallError(failure);
        throw new ChainUnavailableError(
          txHash
            ? `submitted as ${txHash} but the result was not observed: ${e instanceof Error ? e.message : String(e)}`
            : e instanceof Error
              ? e.message
              : String(e),
          raw(e),
        );
      }
    });
  }

  /**
   * Sign every auth entry the simulation says is outstanding.
   *
   * Deliberately a LOOP over `needsNonInvokerSigningBy()` and not a single
   * hardcoded `signAuthEntries({ address: agent })`: the set of addresses is
   * whatever the RPC returned for this particular simulation. Today that is the
   * agent, because the caller's authorization rides on the envelope signature as
   * source-account credentials. If it ever also contains the caller, or a second
   * agent, this still signs the right things.
   */
  private async signAllAuthEntries(
    tx: contract.AssembledTransaction<contract.Result<Decision>>,
    signer: contract.KeypairSigner,
  ): Promise<void> {
    const outstanding = tx.needsNonInvokerSigningBy();
    for (const address of outstanding) {
      const signAuthEntry =
        address === signer.address
          ? signer.signAuthEntry
          : this.opts.agentSigner.canSign(address)
            ? this.opts.agentSigner.authEntrySignerFor(address)
            : undefined;
      if (!signAuthEntry) {
        throw new ChainUnavailableError(
          `no signer configured for auth entry ${address} — add it to AGENT_SECRETS`,
          `needsNonInvokerSigningBy: ${outstanding.join(", ")}`,
        );
      }
      // Sequential, not parallel: `signAuthEntries` mutates the built
      // transaction's operation in place, so two in flight would race.
      await tx.signAuthEntries({ address, signAuthEntry });
    }
  }
}

/** The address an auth entry's credentials name, or `null` for source-account credentials. */
export function credentialAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const creds = entry.credentials();
  if (creds.switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) return null;
  return Address.fromScAddress(creds.address().address()).toString();
}

function unwrap<T>(result: contract.Result<T>): T {
  if (result.isErr()) {
    // `Err` from a `#[contracterror]`. Re-raise in the shape `asContractFailure`
    // reads, so both the simulation-throw path and this one land in one place.
    const name = result.unwrapErr().message;
    const code = Object.entries(Errors).find(([, v]) => v.message === name)?.[0];
    throw new Error(
      code ? `Error(Contract, #${code}) ${name}` : `contract returned an error: ${name}`,
    );
  }
  return result.unwrap();
}

/**
 * Restate the error table in the terms `contractErrors.ts` reads.
 *
 * The SDK builds `errorTypes` itself, from the contract spec — and it uses each
 * error case's **doc comment** as the `message`, not its name:
 *
 * ```js
 * errorTypes: spec.errorCases().reduce(
 *   (acc, curr) => ({ ...acc, [curr.value()]: { message: curr.doc().toString() } }), {})
 * ```
 *
 * It is applied AFTER the caller's options, so passing `errorTypes` to the
 * `Client` constructor has no effect at all. The consequence is not cosmetic:
 * `AlreadyResolved` arrives as *"resolve() is terminal — a second call fails"*,
 * and the undocumented cases — `NotAuthorizedCaller` among them — arrive as an
 * EMPTY STRING. An HTTP mapping keyed on the error name then silently falls
 * through to `unmapped_contract_error`, turning a clean 409 into a 500.
 *
 * Overwriting `tx.options.errorTypes` after the build restores the discriminant
 * -> name table the ABI actually defines.
 */
function useAbiErrorNames(tx: { options: { errorTypes?: Record<number, { message: string }> } }): void {
  tx.options.errorTypes = Errors;
}

/**
 * A failed simulation, reported from the simulation itself rather than from a
 * re-thrown string.
 *
 * `AssembledTransaction.result` reaches the same place by throwing and then
 * regex-matching its own error message, which loses the RPC's original text.
 * §6.1 D2 asks for the raw simulation error, so read it at the source.
 */
function assertSimulationOk(tx: { simulation?: rpc.Api.SimulateTransactionResponse }): void {
  const simulation = tx.simulation;
  if (!simulation || !rpc.Api.isSimulationError(simulation)) return;
  const failure = asContractFailure(new Error(simulation.error));
  if (failure) throw new ContractCallError({ ...failure, raw: simulation.error });
  throw new ChainUnavailableError(`simulation failed: ${simulation.error}`, simulation.error);
}
