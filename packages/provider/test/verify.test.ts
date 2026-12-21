import { describe, expect, it } from "vitest";
import { intentHash, toHex } from "@aegis/canonical";
import { ChallengeBook, verifyPayment, type DecisionReader, type OnChainDecision } from "../src/verify.js";
import type { PaymentPayload, PaymentRequirements, WireIntent } from "../src/x402.js";

const PAY_TO = "GPROVIDER";
const SAC = "CSAC";
const ASSET = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const RESOURCE = "/v1/quote/XLM";
const DID = "ab".repeat(32);
const NOW = 1_000;

function requirements(nonce = "n1"): PaymentRequirements {
  return {
    scheme: "aegis",
    network: "stellar:testnet",
    amount: "500000",
    asset: SAC,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { contract: "CCONTRACT", service_id: "aegis-data-api", asset_id: ASSET, nonce },
  };
}

const intent = (over: Partial<WireIntent> = {}): WireIntent => ({
  agent_id: "agent-1",
  service_id: "aegis-data-api",
  asset: ASSET,
  amount: "0.05",
  purpose: "x402 /v1/quote/XLM",
  client_ref: "n1",
  ...over,
});

const hashOf = (i: WireIntent) =>
  toHex(
    intentHash({
      agentId: i.agent_id,
      serviceId: i.service_id,
      asset: i.asset,
      amount: 500000n,
      purpose: i.purpose,
      clientRef: i.client_ref,
    }),
  );

function decision(over: Partial<OnChainDecision> = {}): OnChainDecision {
  return {
    intentHash: hashOf(intent()),
    agent: "GAGENT",
    serviceId: "aegis-data-api",
    asset: SAC,
    amount: 500000n,
    verdict: "Approved",
    reasonCode: "Ok",
    destination: PAY_TO,
    settled: true,
    ...over,
  };
}

function setup(d: OnChainDecision | null = decision(), delayMs = 0) {
  const book = new ChallengeBook();
  book.issue({ requirements: requirements(), resource: RESOURCE, expiresAt: NOW + 300 });
  const chain: DecisionReader = {
    getDecision: async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return d ?? undefined;
    },
    settlementTx: async () => "cd".repeat(32),
  };
  return { book, chain };
}

const pay = (over: Partial<WireIntent> = {}, decisionId = DID): PaymentPayload => ({
  x402Version: 2,
  accepted: requirements(),
  payload: { decision_id: decisionId, intent: intent(over) },
});

describe("verifyPayment", () => {
  it("searches for the settlement from the decision's own ledger", async () => {
    const { book, chain } = setup(decision({ ledgerSeq: 6_368_000 }));
    let from: number | undefined;
    chain.settlementTx = async (_id, fromLedger) => {
      from = fromLedger;
      return "ef".repeat(32);
    };
    const v = await verifyPayment(pay(), RESOURCE, book, chain, NOW);
    expect(v).toMatchObject({ ok: true, settlementTx: "ef".repeat(32) });
    expect(from).toBe(6_368_000);
  });

  it("accepts an Approved, settled decision for this challenge, once", async () => {
    const { book, chain } = setup();
    const v = await verifyPayment(pay(), RESOURCE, book, chain, NOW);
    expect(v).toMatchObject({ ok: true, settlementTx: "cd".repeat(32) });
    const again = await verifyPayment(pay(), RESOURCE, book, chain, NOW);
    expect(again).toMatchObject({ ok: false, reason: "unknown_or_expired_challenge" });
  });

  it.each([
    ["Rejected over the cap", decision({ verdict: "Rejected", reasonCode: "CapExceeded" }), "decision_rejected_CapExceeded"],
    ["escalated, not yet approved", decision({ verdict: "RequiresApproval", reasonCode: "PendingApproval", settled: false }), "decision_requiresapproval_PendingApproval"],
    ["approved but not settled", decision({ settled: false }), "decision_not_settled_yet"],
    ["paid to another account", decision({ destination: "GELSEWHERE" }), "paid_to_another_account"],
    ["for another intent", decision({ intentHash: "00".repeat(32) }), "decision_is_for_another_intent"],
    ["unknown on chain", null, "decision_not_found"],
  ])("refuses a decision %s", async (_l, d, reason) => {
    const { book, chain } = setup(d);
    expect(await verifyPayment(pay(), RESOURCE, book, chain, NOW)).toMatchObject({ ok: false, reason });
  });

  it("refuses an intent not bound to the challenge nonce", async () => {
    const { book, chain } = setup();
    expect(await verifyPayment(pay({ client_ref: "other" }), RESOURCE, book, chain, NOW)).toMatchObject({ reason: "intent_not_bound_to_challenge" });
  });

  it("refuses an intent for less than the price", async () => {
    const { book, chain } = setup();
    expect(await verifyPayment(pay({ amount: "0.04" }), RESOURCE, book, chain, NOW)).toMatchObject({ reason: "intent_amount_is_not_the_price" });
  });

  it("refuses a challenge presented for another resource", async () => {
    const { book, chain } = setup();
    expect(await verifyPayment(pay(), "/v1/quote/BTC", book, chain, NOW)).toMatchObject({ reason: "challenge_for_another_resource" });
  });

  it("refuses an expired challenge", async () => {
    const { book, chain } = setup();
    expect(await verifyPayment(pay(), RESOURCE, book, chain, NOW + 301)).toMatchObject({ reason: "unknown_or_expired_challenge" });
  });

  it("serves only one of two concurrent requests carrying the same decision", async () => {
    const { book, chain } = setup(decision(), 20);
    book.issue({ requirements: requirements("n2"), resource: RESOURCE, expiresAt: NOW + 300 });
    const second: PaymentPayload = { ...pay(), accepted: requirements("n2") };
    const [a, b] = await Promise.all([
      verifyPayment(pay(), RESOURCE, book, chain, NOW),
      verifyPayment(second, RESOURCE, book, chain, NOW),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });

  it("lets a decision be retried after a failure the client can fix", async () => {
    const d = decision({ settled: false });
    const { book, chain } = setup(d);
    expect((await verifyPayment(pay(), RESOURCE, book, chain, NOW)).ok).toBe(false);
    d.settled = true;
    expect((await verifyPayment(pay(), RESOURCE, book, chain, NOW)).ok).toBe(true);
  });
});
