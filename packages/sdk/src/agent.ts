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
import { canonicalIntent, formatAmount, intentHash, parseAmount, toHex } from "@aegis/canonical";
import { checkEntry } from "./verify.js";
import {
  PaymentRefusedError,
  decodeB64Json,
  encodeB64Json,
  type AegisPaymentRequirements,
  type PaymentRequiredBody,
  type SettlementResponseBody,
} from "./x402.js";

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

export interface PaidFetchOptions {
  /** Refuse to even ask the policy above this price, e.g. "0.10". */
  maxPrice?: string;
  /** How long to wait for the settlement worker. Default 90 s. */
  settlementTimeoutMs?: number;
  /** Free text hashed into the intent. Defaults to "x402 <url>". */
  purpose?: string;
}

export interface PaidFetchResult {
  response: Response;
  /** Present when this call paid. */
  payment?: {
    decisionId: string;
    amount: string;
    payTo: string;
    settlement: SettlementResponseBody | undefined;
  };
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

  /** A fresh agent key. Keep `secretKey` where only the agent can read it. */
  static generateKey(): { secretKey: string; address: string } {
    const kp = Keypair.random();
    return { secretKey: kp.secret(), address: kp.publicKey() };
  }

  /**
   * Create the agent's account on testnet through friendbot. The contract checks
   * the agent's signature against its account, so the account has to exist.
   * Idempotent: an account that already exists is left alone.
   */
  async fundOnTestnet(horizonUrl = "https://horizon-testnet.stellar.org"): Promise<"created" | "exists"> {
    const probe = await this.http(`${horizonUrl}/accounts/${this.address}`);
    if (probe.ok) return "exists";
    const res = await this.http(`https://friendbot.stellar.org/?addr=${encodeURIComponent(this.address)}`);
    if (!res.ok) throw new AegisError(res.status, "friendbot_failed", await res.text(), null);
    return "created";
  }

  /**
   * Enroll this key under `agentId` with the gateway's pilot policy. Proves key
   * possession by signing `AEGIS-ENROLL-v1:{contract}:{agent_id}:{address}`.
   * Enrolling again with the same id and key is a no-op.
   */
  async enroll(): Promise<Record<string, unknown>> {
    let contractId = this.opts.contractId;
    if (!contractId) {
      const res = await this.http(`${this.base}/health`);
      contractId = String(((await res.json()) as { contract_id?: string }).contract_id ?? "");
      if (!contractId) throw new AegisError(res.status, "no_contract", "gateway /health reported no contract_id", null);
    }
    const message = `AEGIS-ENROLL-v1:${contractId}:${this.opts.agentId}:${this.address}`;
    return this.post("/v1/agents/enroll", {
      agent_id: this.opts.agentId,
      address: this.address,
      signature: this.keypair.sign(Buffer.from(message, "utf8")).toString("base64"),
    });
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

  /**
   * `fetch` for x402-priced APIs that accept the `aegis` scheme. A 402 is answered by
   * asking the policy; only an Approved, settled decision is presented as payment.
   * A Rejected or escalated decision throws `PaymentRefusedError`: no money moves and
   * the request is not retried.
   */
  async fetchPaid(url: string, init: RequestInit = {}, opts: PaidFetchOptions = {}): Promise<PaidFetchResult> {
    const first = await this.http(url, init);
    if (first.status !== 402) return { response: first };

    const required = decodeB64Json<PaymentRequiredBody>(first.headers.get("payment-required"));
    const req = required?.accepts.find((a) => a.scheme === "aegis") as AegisPaymentRequirements | undefined;
    if (!required || !req) {
      throw new AegisError(402, "no_aegis_scheme", `${url} answered 402 without an "aegis" payment option`, required);
    }
    if (this.opts.contractId && req.extra.contract !== this.opts.contractId) {
      throw new AegisError(402, "foreign_contract", `${url} asks for a decision on ${req.extra.contract}`, required);
    }
    const amount = formatAmount(BigInt(req.amount));
    if (opts.maxPrice !== undefined && BigInt(req.amount) > parseAmount(opts.maxPrice)) {
      throw new AegisError(402, "over_max_price", `${url} costs ${amount}, above maxPrice ${opts.maxPrice}`, required);
    }

    const intent: PaymentIntent = {
      serviceId: req.extra.service_id,
      asset: req.extra.asset_id,
      amount,
      purpose: opts.purpose ?? `x402 ${required.resource.url}`,
      clientRef: req.extra.nonce,
    };
    const decision = await this.authorize(intent);
    if (decision.verdict !== "Approved") {
      throw new PaymentRefusedError(decision.verdict, decision.reasonCode, decision.decisionId, url);
    }
    if (decision.destination !== req.payTo) {
      // The contract will pay its bound account; if that is not who is asking, do not proceed.
      throw new AegisError(402, "payee_mismatch", `the contract pays ${String(decision.destination)}, ${url} asks for ${req.payTo}`, required);
    }
    await this.waitForSettlement(decision.decisionId, opts.settlementTimeoutMs ?? 90_000);

    const headers = new Headers(init.headers);
    headers.set(
      "payment-signature",
      encodeB64Json({
        x402Version: 2,
        accepted: req,
        payload: { decision_id: decision.decisionId, intent: this.wire(intent) },
      }),
    );
    const paid = await this.http(url, { ...init, headers });
    return {
      response: paid,
      payment: {
        decisionId: decision.decisionId,
        amount,
        payTo: req.payTo,
        settlement: decodeB64Json<SettlementResponseBody>(paid.headers.get("payment-response")),
      },
    };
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
