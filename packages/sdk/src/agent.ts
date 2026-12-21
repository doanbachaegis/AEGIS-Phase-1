/**
 * `AegisAgent`: an AI agent's handle on AEGIS.
 *
 * The agent keeps its secret key. `authorize()` runs the prepare, sign, submit
 * round trip against an AEGIS gateway: the gateway prepares the contract call, the
 * agent checks it and signs its own authorization entry locally, and the gateway
 * submits. The contract decides, and the decision is on chain before the call
 * returns. An Approved decision is then paid by the settlement worker to the
 * service's bound account; the agent never sends money itself.
 */
import { Keypair, Networks, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import { canonicalIntent, intentHash, parseAmount, toHex } from "@aegis/canonical";
import { checkEntry } from "./verify.js";

export interface AegisAgentOptions {
  /** e.g. https://aegis-production-2216.up.railway.app */
  gatewayUrl: string;
  /** Bearer key for the gateway's write paths. */
  apiKey: string;
  /** The agent_id the gateway registry maps to this key's address. */
  agentId: string;
  /** The agent's own secret key. It never leaves this process. */
  secretKey: string;
  /** Pin the contract: refuse to sign for any other. Recommended. */
  contractId?: string;
  /** Defaults to the testnet passphrase. */
  networkPassphrase?: string;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

export interface PaymentIntent {
  serviceId: string;
  /** "CODE:ISSUER", e.g. "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" */
  asset: string;
  /** Decimal string with at most 7 places, e.g. "1.25". Never a JS number. */
  amount: string;
  purpose: string;
  clientRef: string;
}

export type Verdict = "Approved" | "Rejected" | "RequiresApproval";

export interface AuthorizationResult {
  verdict: Verdict;
  reasonCode: string;
  decisionId: string;
  intentHash: string;
  /** Where an Approved decision will be paid, bound on chain. */
  destination: string | null;
  settled: boolean;
  /** The authorize() transaction. Null when the intent had been decided before. */
  txHash: string | null;
  /** True when the gateway answered a replay from storage without a new transaction. */
  replay: boolean;
  /** The gateway's full response body, for logging. */
  raw: Record<string, unknown>;
}

export class AegisError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "AegisError";
  }
}

export class AegisAgent {
  private readonly keypair: Keypair;
  private readonly passphrase: string;
  private readonly http: typeof fetch;
  private readonly base: string;

  constructor(private readonly opts: AegisAgentOptions) {
    this.keypair = Keypair.fromSecret(opts.secretKey);
    this.passphrase = opts.networkPassphrase ?? Networks.TESTNET;
    this.http = opts.fetch ?? fetch;
    this.base = opts.gatewayUrl.replace(/\/+$/, "");
  }

  get address(): string {
    return this.keypair.publicKey();
  }

  /** The intent hash, computed locally from the canonical bytes (packages/canonical/SPEC.md). */
  intentHash(intent: PaymentIntent): string {
    return toHex(intentHash(this.canonical(intent)));
  }

  /** Ask the policy for a decision. Resolves once the decision is on chain. */
  async authorize(intent: PaymentIntent): Promise<AuthorizationResult> {
    const body = this.wire(intent);
    const localHash = this.intentHash(intent);
    const prepared = await this.post("/v1/intents/prepare", body);

    if (prepared.intent_hash !== localHash) {
      throw new AegisError(0, "intent_hash_mismatch", `gateway hashed the intent to ${String(prepared.intent_hash)}, this agent to ${localHash}`, prepared);
    }
    if (prepared.status === "already_decided") {
      return this.result(prepared.decision as Record<string, unknown>, null, true);
    }

    const validUntil = Number(prepared.valid_until_ledger);
    const entries = (prepared.auth_entries as { xdr: string; address: string | null }[]).map((e) =>
      xdr.SorobanAuthorizationEntry.fromXDR(e.xdr, "base64"),
    );
    const signed: string[] = [];
    let mine = 0;
    for (const entry of entries) {
      const creds = entry.credentials();
      const isAddress = creds.switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddress();
      const forMe =
        isAddress &&
        (prepared.auth_entries as { address: string | null }[])[signed.length]?.address === this.address;
      if (!forMe) {
        signed.push(entry.toXDR("base64"));
        continue;
      }
      checkEntry(entry, {
        contractId: this.opts.contractId,
        agentAddress: this.address,
        intentHashHex: localHash,
        serviceId: intent.serviceId,
        amountStroops: parseAmount(intent.amount),
      });
      const s = await authorizeEntry(entry, this.keypair, validUntil, this.passphrase);
      signed.push(s.toXDR("base64"));
      mine += 1;
    }
    if (mine === 0) {
      throw new AegisError(0, "nothing_to_sign", "the prepared call has no entry for this agent to sign", prepared);
    }

    const submitted = await this.post("/v1/intents/submit", { intent: body, auth_entries: signed });
    return this.result(submitted, (submitted.tx_hash as string | null) ?? null, false);
  }

  /** Read a decision back from the gateway (which reads it from the contract). */
  async decision(decisionId: string): Promise<Record<string, unknown>> {
    const res = await this.http(`${this.base}/v1/decisions/${decisionId}`);
    const json = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new AegisError(res.status, String(json.error ?? "error"), String(json.detail ?? res.statusText), json);
    return json;
  }

  /** Poll until the settlement worker has paid an Approved decision. */
  async waitForSettlement(decisionId: string, timeoutMs = 90_000, intervalMs = 2_000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const d = await this.decision(decisionId);
      if (d.settled === true) return d;
      if (Date.now() > deadline) throw new AegisError(0, "settlement_timeout", `decision ${decisionId} not settled after ${timeoutMs} ms`, d);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  private canonical(intent: PaymentIntent) {
    return {
      agentId: this.opts.agentId,
      serviceId: intent.serviceId,
      asset: intent.asset,
      amount: parseAmount(intent.amount),
      purpose: intent.purpose,
      clientRef: intent.clientRef,
    };
  }

  /** Exactly the bytes the gateway will hash; asserted equal through intent_hash. */
  canonicalHex(intent: PaymentIntent): string {
    return toHex(canonicalIntent(this.canonical(intent)));
  }

  private wire(intent: PaymentIntent): Record<string, string> {
    return {
      agent_id: this.opts.agentId,
      service_id: intent.serviceId,
      asset: intent.asset,
      amount: intent.amount,
      purpose: intent.purpose,
      client_ref: intent.clientRef,
    };
  }

  private result(d: Record<string, unknown>, txHash: string | null, replay: boolean): AuthorizationResult {
    return {
      verdict: d.verdict as Verdict,
      reasonCode: String(d.reason_code),
      decisionId: String(d.decision_id),
      intentHash: String(d.intent_hash),
      destination: (d.destination as string | null) ?? null,
      settled: d.settled === true,
      txHash,
      replay,
      raw: d,
    };
  }

  private async post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const res = await this.http(`${this.base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new AegisError(res.status, String(json.error ?? "http_error"), String(json.detail ?? res.statusText), json);
    }
    return json;
  }
}
