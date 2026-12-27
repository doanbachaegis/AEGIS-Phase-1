/**
 * The API provider's side of the `aegis` scheme: decide whether a request has
 * been paid for, from the contract, before serving it.
 *
 * Nothing here trusts the AEGIS gateway or the client. The decision is read from
 * contract storage by simulation, the intent hash is recomputed locally from the
 * preimage the client sends, and the settlement transaction is found in the
 * contract's own events.
 */
import { intentHash, parseAmount, toHex } from "@aegis/canonical";
import type { PaymentPayload, PaymentRequirements } from "./x402.js";

export interface OnChainDecision {
  intentHash: string;
  agent: string;
  serviceId: string;
  asset: string;
  amount: bigint;
  /** "Approved" | "Rejected" | "RequiresApproval" */
  verdict: string;
  reasonCode: string;
  destination: string | undefined;
  settled: boolean;
  /** Ledger the decision was written in; where the settlement search starts. */
  ledgerSeq?: number | undefined;
}

export interface DecisionReader {
  getDecision(decisionId: string): Promise<OnChainDecision | undefined>;
  /** The settle() transaction for a decision, from contract events. */
  settlementTx(decisionId: string, fromLedger?: number): Promise<string | undefined>;
}

export interface Challenge {
  requirements: PaymentRequirements;
  resource: string;
  expiresAt: number;
}

export type Verification =
  | { ok: true; decision: OnChainDecision; settlementTx: string | undefined }
  | { ok: false; status: number; reason: string };

/** Issued challenges and used decisions. In memory: a restart voids open challenges. */
export class ChallengeBook {
  private readonly open = new Map<string, Challenge>();
  private readonly spentDecisions = new Set<string>();

  issue(c: Challenge): void {
    this.open.set(c.requirements.extra.nonce, c);
  }

  find(nonce: string, now: number): Challenge | undefined {
    const c = this.open.get(nonce);
    if (!c) return undefined;
    if (c.expiresAt < now) {
      this.open.delete(nonce);
      return undefined;
    }
    return c;
  }

  /**
   * Reserve a decision for one verification. Taken BEFORE the chain read, so two
   * concurrent requests carrying the same decision cannot both be served.
   */
  claim(decisionId: string): boolean {
    if (this.spentDecisions.has(decisionId)) return false;
    this.spentDecisions.add(decisionId);
    return true;
  }

  /** Give a claim back after a verification that failed for a reason the client can fix. */
  release(decisionId: string): void {
    this.spentDecisions.delete(decisionId);
  }

  redeem(nonce: string): void {
    this.open.delete(nonce);
  }
}

const DECISION_ID = /^[0-9a-f]{64}$/;

export async function verifyPayment(
  payment: PaymentPayload | undefined,
  resource: string,
  book: ChallengeBook,
  chain: DecisionReader,
  now: number,
): Promise<Verification> {
  if (!payment || payment.x402Version !== 2 || payment.accepted?.scheme !== "aegis") {
    return { ok: false, status: 400, reason: "malformed_payment" };
  }
  const req = payment.accepted;
  const challenge = book.find(req.extra?.nonce ?? "", now);
  if (!challenge) return { ok: false, status: 402, reason: "unknown_or_expired_challenge" };
  if (challenge.resource !== resource) return { ok: false, status: 402, reason: "challenge_for_another_resource" };
  // The client may echo the requirements, but the API judges against what IT issued.
  const issued = challenge.requirements;

  const { decision_id: decisionId, intent } = payment.payload ?? ({} as PaymentPayload["payload"]);
  if (!DECISION_ID.test(decisionId ?? "")) return { ok: false, status: 400, reason: "malformed_decision_id" };
  if (!intent) return { ok: false, status: 400, reason: "missing_intent" };
  if (!book.claim(decisionId)) return { ok: false, status: 402, reason: "decision_already_used" };
  const result = await judge(intent, decisionId, issued, chain);
  if (result.ok) book.redeem(issued.extra.nonce);
  else book.release(decisionId);
  return result;
}

async function judge(
  intent: PaymentPayload["payload"]["intent"],
  decisionId: string,
  issued: PaymentRequirements,
  chain: DecisionReader,
): Promise<Verification> {

  if (intent.client_ref !== issued.extra.nonce) return { ok: false, status: 402, reason: "intent_not_bound_to_challenge" };
  if (intent.service_id !== issued.extra.service_id) return { ok: false, status: 402, reason: "intent_for_another_service" };
  if (intent.asset !== issued.extra.asset_id) return { ok: false, status: 402, reason: "intent_in_another_asset" };
  let hash: string;
  let amount: bigint;
  try {
    amount = parseAmount(intent.amount);
    hash = toHex(
      intentHash({
        agentId: intent.agent_id,
        serviceId: intent.service_id,
        asset: intent.asset,
        amount,
        purpose: intent.purpose,
        clientRef: intent.client_ref,
      }),
    );
  } catch {
    return { ok: false, status: 400, reason: "intent_does_not_canonicalize" };
  }
  if (amount !== BigInt(issued.amount)) return { ok: false, status: 402, reason: "intent_amount_is_not_the_price" };

  let d: OnChainDecision | undefined;
  try {
    d = await chain.getDecision(decisionId);
  } catch {
    return { ok: false, status: 503, reason: "chain_unavailable" };
  }
  if (!d) return { ok: false, status: 402, reason: "decision_not_found" };
  if (d.intentHash !== hash) return { ok: false, status: 402, reason: "decision_is_for_another_intent" };
  if (d.verdict !== "Approved") return { ok: false, status: 402, reason: `decision_${d.verdict.toLowerCase()}_${d.reasonCode}` };
  if (!d.settled) return { ok: false, status: 402, reason: "decision_not_settled_yet" };
  if (d.destination !== issued.payTo) return { ok: false, status: 402, reason: "paid_to_another_account" };
  if (d.asset !== issued.asset) return { ok: false, status: 402, reason: "paid_in_another_asset" };
  if (d.amount !== BigInt(issued.amount)) return { ok: false, status: 402, reason: "paid_another_amount" };

  let settlementTx: string | undefined;
  try {
    settlementTx = await chain.settlementTx(decisionId, d.ledgerSeq);
  } catch {
    settlementTx = undefined;
  }
  return { ok: true, decision: d, settlementTx };
}
