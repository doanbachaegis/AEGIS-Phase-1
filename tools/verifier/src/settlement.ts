/**
 * Phase 2 settlement verification: one transaction hash, public data only.
 *
 * In Phase 2 the contract pays (DECISIONS.md #11): a settlement is a single
 * `settle(decision_id, destination)` invocation whose SAC transfer moves the
 * money from the treasury to the decision's bound destination. There is no
 * receipt to trust and no memo on the transaction (DECISIONS.md #12). This
 * module answers the same question as the Phase 1 verifier, "is this payment
 * the payment the contract authorized?", from:
 *
 *   horizon      the transaction, its one operation and its balance change
 *   soroban-rpc  the decision, the treasury and the service binding, read from
 *                the contract by simulation; the settle event, while the RPC
 *                still serves the transaction
 *   registry     the published services.json, as a claim being tested
 *   derived      the memo commitment, recomputed locally
 *
 * The same two invariants as `cli.ts` hold: no AEGIS API, no `@aegis/bindings`.
 */
import { Asset, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { memoHash, toHex } from "@aegis/canonical";
import type { ChainDecision, ChainReader } from "./chain.js";
import { SourceUnavailableError } from "./horizon.js";
import type { ServiceRegistry } from "./registry.js";
import { fail, pass, unavailable, type Check } from "./types.js";

/** The Horizon fields of an `invoke_host_function` operation this module reads. */
export interface InvokeOperation {
  type: string;
  function?: string;
  parameters?: { value: string; type: string }[];
  asset_balance_changes?: {
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
    type: string;
    from?: string;
    to?: string;
    amount: string;
  }[];
}

export interface SettleCall {
  contractId: string;
  fn: string;
  decisionId: Uint8Array;
  destination: string;
}

const eq = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Decode `settle(decision_id, destination)` out of Horizon's operation parameters. */
export function decodeSettleCall(op: InvokeOperation): SettleCall | { error: string } {
  const params = op.parameters ?? [];
  if (params.length !== 4) return { error: `expected 4 parameters (contract, function, 2 args), got ${params.length}` };
  try {
    const [c, f, id, dest] = params.map((p) => scValToNative(xdr.ScVal.fromXDR(p.value, "base64")));
    if (!(id instanceof Uint8Array) || id.length !== 32) return { error: "decision_id argument is not 32 bytes" };
    return { contractId: String(c), fn: String(f), decisionId: Uint8Array.from(id), destination: String(dest) };
  } catch (e) {
    return { error: `parameters do not decode: ${(e as Error).message}` };
  }
}

/** Horizon's 7-decimal amount string, as stroops. */
export function stroopsOf(decimal: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(decimal);
  if (!m) throw new Error(`not a 7-decimal amount: ${decimal}`);
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0") || "0");
}

export function checkOneInvoke(ops: InvokeOperation[]): { check: Check; op?: InvokeOperation } {
  const title = "the transaction is exactly one contract invocation";
  if (ops.length !== 1) return { check: fail("tx.single_invoke", "horizon", title, `${ops.length} operations`, "1", String(ops.length)) };
  const op = ops[0]!;
  if (op.type !== "invoke_host_function") {
    return { check: fail("tx.single_invoke", "horizon", title, `operation is ${op.type}`, "invoke_host_function", op.type) };
  }
  return { check: pass("tx.single_invoke", "horizon", title, "one invoke_host_function operation"), op };
}

export function checkSettleCall(call: SettleCall | { error: string }, contractId: string): Check {
  const title = "it calls settle() on the AEGIS contract";
  if ("error" in call) return fail("tx.settle_call", "horizon", title, call.error);
  if (call.contractId !== contractId) return fail("tx.settle_call", "horizon", title, "another contract", contractId, call.contractId);
  if (call.fn !== "settle") return fail("tx.settle_call", "horizon", title, "another function", "settle", call.fn);
  return pass("tx.settle_call", "horizon", title, `settle(${toHex(call.decisionId)}, ${call.destination})`);
}

export function checkDecisionSettled(d: ChainDecision): Check {
  const title = "the decision is Approved and settled";
  if (d.verdict !== "Approved") return fail("decision.approved_settled", "soroban-rpc", title, "not Approved", "Approved", d.verdict);
  if (!d.settled) return fail("decision.approved_settled", "soroban-rpc", title, "settled is false", "true", "false");
  return pass("decision.approved_settled", "soroban-rpc", title, `verdict ${d.verdict}, settled true`);
}

export function checkCallDestination(call: SettleCall, d: ChainDecision): Check {
  const title = "settle() named the destination the decision is bound to";
  if (!d.destination) return fail("binding.call_destination", "soroban-rpc", title, "the decision carries no destination");
  if (call.destination !== d.destination) {
    return fail("binding.call_destination", "soroban-rpc", title, "mismatch", d.destination, call.destination);
  }
  return pass("binding.call_destination", "soroban-rpc", title, d.destination);
}

export function checkTransfer(
  op: InvokeOperation,
  d: ChainDecision,
  treasury: string | undefined,
  networkPassphrase: string,
): Check[] {
  const changes = (op.asset_balance_changes ?? []).filter((c) => c.type === "transfer");
  if (changes.length !== 1) {
    return [fail("payment.single_transfer", "horizon", "exactly one asset transfer moved", `${changes.length} transfers`, "1", String(changes.length))];
  }
  const t = changes[0]!;
  const out: Check[] = [pass("payment.single_transfer", "horizon", "exactly one asset transfer moved", `${t.amount} ${t.asset_code ?? t.asset_type}`)];

  const toTitle = "the money reached the decision's bound destination";
  out.push(
    t.to === d.destination
      ? pass("payment.destination", "horizon", toTitle, String(t.to))
      : fail("payment.destination", "horizon", toTitle, "mismatch", String(d.destination), String(t.to)),
  );

  const amtTitle = "the amount is the decision's amount, to the stroop";
  let paid: bigint | undefined;
  try {
    paid = stroopsOf(t.amount);
  } catch {
    paid = undefined;
  }
  out.push(
    paid === d.amount
      ? pass("payment.amount", "horizon", amtTitle, `${d.amount} stroops`)
      : fail("payment.amount", "horizon", amtTitle, "mismatch", `${d.amount} stroops`, `${t.amount}`),
  );

  const assetTitle = "the asset is the decision's asset (CODE:ISSUER derives its SAC)";
  if (!t.asset_code || !t.asset_issuer) {
    out.push(fail("payment.asset", "derived", assetTitle, `asset_type ${t.asset_type}`));
  } else {
    const sac = new Asset(t.asset_code, t.asset_issuer).contractId(networkPassphrase);
    out.push(
      sac === d.asset
        ? pass("payment.asset", "derived", assetTitle, `${t.asset_code}:${t.asset_issuer} -> ${sac}`)
        : fail("payment.asset", "derived", assetTitle, "mismatch", d.asset, sac),
    );
  }

  const fromTitle = "the money came from the treasury the contract names";
  out.push(
    treasury === undefined
      ? unavailable("payment.source", "soroban-rpc", fromTitle, "the contract returned no treasury")
      : t.from === treasury
        ? pass("payment.source", "soroban-rpc", fromTitle, treasury)
        : fail("payment.source", "soroban-rpc", fromTitle, "mismatch", treasury, String(t.from)),
  );
  return out;
}

export function checkRegistryBinding(
  d: ChainDecision,
  onChain: string | undefined,
  registry: ServiceRegistry | undefined,
): Check[] {
  const out: Check[] = [];
  const chainTitle = `get_service("${d.serviceId}") still names the destination`;
  out.push(
    onChain === d.destination
      ? pass("binding.service", "soroban-rpc", chainTitle, String(onChain))
      : fail(
          "binding.service",
          "soroban-rpc",
          chainTitle,
          "the service has been rebound since; the decision keeps the account it was approved for",
          String(d.destination),
          String(onChain),
        ),
  );
  const regTitle = "the published services.json agrees with the chain";
  if (!registry) {
    out.push(unavailable("binding.registry", "registry", regTitle, "no registry given"));
  } else {
    const published = registry.services.get(d.serviceId);
    out.push(
      published === d.destination
        ? pass("binding.registry", "registry", regTitle, `${registry.path}: ${published}`)
        : fail("binding.registry", "registry", regTitle, "mismatch", String(d.destination), String(published)),
    );
  }
  return out;
}

export function checkMemoCommitment(d: ChainDecision, contractMemo: Uint8Array): Check {
  const title = "memo_hash == sha256(intent_hash || policy_version || decision_id)";
  const local = memoHash(d.intentHash, d.policyVersion, d.decisionId);
  return eq(local, contractMemo)
    ? pass("commitment.memo_hash", "derived", title, `${toHex(local)} (local) == contract memo_hash()`)
    : fail("commitment.memo_hash", "derived", title, "contract and local disagree", toHex(local), toHex(contractMemo));
}

/** The `settled_event` the settle() invocation published, if the RPC still serves it. */
export async function settledEventMemo(rpcUrl: string, txHash: string): Promise<Uint8Array | "expired" | "absent"> {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  let res: rpc.Api.GetTransactionResponse;
  try {
    res = await server.getTransaction(txHash);
  } catch (e) {
    throw new SourceUnavailableError("Soroban RPC getTransaction failed", { cause: e });
  }
  if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return "expired";
  if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) return "absent";
  const groups = (res as { events?: { contractEventsXdr?: xdr.ContractEvent[][] } }).events?.contractEventsXdr ?? [];
  for (const ev of groups.flat()) {
    const body = ev.body().v0();
    const topics = body.topics();
    if (topics.length === 0 || topics[0]!.switch() !== xdr.ScValType.scvSymbol()) continue;
    if (topics[0]!.sym().toString() !== "settled_event") continue;
    const data = scValToNative(body.data()) as Record<string, unknown>;
    const m = data["memo_hash"];
    if (m instanceof Uint8Array) return Uint8Array.from(m);
  }
  return "absent";
}

export function checkSettledEvent(event: Uint8Array | "expired" | "absent", contractMemo: Uint8Array): Check | undefined {
  const title = "the settle event carries the same memo_hash";
  if (event === "expired") return undefined; // RPC retention passed; the memo_hash view still covers it
  if (event === "absent") return fail("commitment.settled_event", "soroban-rpc", title, "no settled_event in the transaction");
  return eq(event, contractMemo)
    ? pass("commitment.settled_event", "soroban-rpc", title, toHex(event))
    : fail("commitment.settled_event", "soroban-rpc", title, "mismatch", toHex(contractMemo), toHex(event));
}

export interface SettlementInputs {
  txHash: string;
  contractId: string;
  networkPassphrase: string;
  rpcUrl: string;
  successful: boolean;
  ops: InvokeOperation[];
  chain: ChainReader;
  registry: ServiceRegistry | undefined;
}

/** Orchestrate every Phase 2 check. Network failures become `unavailable`, never `pass`. */
export async function settlementChecks(i: SettlementInputs): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(
    i.successful
      ? pass("tx.successful", "horizon", "the transaction exists and succeeded", i.txHash)
      : fail("tx.successful", "horizon", "the transaction exists and succeeded", "successful == false"),
  );
  if (i.registry?.contractId) {
    checks.push(
      i.registry.contractId === i.contractId
        ? pass("registry.contract", "registry", "the contract is the one services.json publishes", i.contractId)
        : fail("registry.contract", "registry", "the contract is the one services.json publishes", "mismatch", i.registry.contractId, i.contractId),
    );
  }
  const one = checkOneInvoke(i.ops);
  checks.push(one.check);
  if (!one.op) return checks;
  const call = decodeSettleCall(one.op);
  checks.push(checkSettleCall(call, i.contractId));
  if ("error" in call || call.fn !== "settle") return checks;

  let d: ChainDecision | "not-found";
  try {
    d = await i.chain.getDecision(call.decisionId);
  } catch (e) {
    checks.push(unavailable("decision.found", "soroban-rpc", "the decision is readable from the contract ID alone", (e as Error).message));
    return checks;
  }
  if (d === "not-found") {
    checks.push(fail("decision.found", "soroban-rpc", "the decision is readable from the contract ID alone", "DecisionNotFound"));
    return checks;
  }
  checks.push(pass("decision.found", "soroban-rpc", "the decision is readable from the contract ID alone", toHex(d.decisionId)));
  checks.push(checkDecisionSettled(d));
  checks.push(checkCallDestination(call, d));

  let treasury: string | undefined;
  let bound: string | undefined;
  try {
    treasury = await i.chain.treasury();
    bound = await i.chain.serviceDestination(d.serviceId);
  } catch (e) {
    checks.push(unavailable("binding.service", "soroban-rpc", "treasury and service binding readable", (e as Error).message));
  }
  checks.push(...checkTransfer(one.op, d, treasury, i.networkPassphrase));
  if (i.registry?.treasury !== undefined && treasury !== undefined) {
    checks.push(
      i.registry.treasury === treasury
        ? pass("registry.treasury", "registry", "services.json publishes the same treasury", treasury)
        : fail("registry.treasury", "registry", "services.json publishes the same treasury", "mismatch", treasury, i.registry.treasury),
    );
  }
  checks.push(...checkRegistryBinding(d, bound, i.registry));

  try {
    const contractMemo = await i.chain.memoHash(d.decisionId);
    if (contractMemo === "not-found") throw new Error("memo_hash: DecisionNotFound");
    checks.push(checkMemoCommitment(d, contractMemo));
    const ev = checkSettledEvent(await settledEventMemo(i.rpcUrl, i.txHash), contractMemo);
    if (ev) checks.push(ev);
  } catch (e) {
    checks.push(unavailable("commitment.memo_hash", "soroban-rpc", "memo commitment checkable", (e as Error).message));
  }
  return checks;
}
