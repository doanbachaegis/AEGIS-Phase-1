import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { intentHash, parseAmount, toHex } from "@aegis/canonical";
import {
  AegisPaywall,
  TESTNET_USDC,
  decodeHeader,
  encodeHeader,
  type DecisionReader,
  type OnChainDecision,
  type PaymentPayload,
  type PaymentRequired,
  type SettlementResponse,
} from "../src/index.js";

const CONTRACT = "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO";
const PAY_TO = "GBOPBEPXCSWMB6JLBN7XEDTPROJH2JWK3ZN2YLAXBU3WCQI4BU2XOXAF";
const SERVICE = "acme-weather";
const DID = "cd".repeat(32);

/** A chain where the agent's decision for whatever intent it presents is Approved and settled. */
function fakeChain(over: Partial<OnChainDecision> = {}, bound: string | null = PAY_TO) {
  let decided: OnChainDecision | undefined;
  const reader: DecisionReader & { boundDestination(s: string): Promise<string | undefined>; decide(d: OnChainDecision): void } = {
    getDecision: async () => decided,
    settlementTx: async () => "ef".repeat(32),
    boundDestination: async () => bound ?? undefined,
    decide: (d) => {
      decided = { ...d, ...over };
    },
  };
  return reader;
}

/** What an agent does: answer the challenge with an intent whose client_ref is the nonce. */
function answer(paywall: AegisPaywall, chain: ReturnType<typeof fakeChain>, challengeHeader: string): string {
  const req = decodeHeader<PaymentRequired>(challengeHeader)!.accepts[0]!;
  const intent = {
    agent_id: "acme-bot",
    service_id: req.extra.service_id,
    asset: req.extra.asset_id,
    amount: "0.05",
    purpose: "weather",
    client_ref: req.extra.nonce,
  };
  const hash = toHex(
    intentHash({
      agentId: intent.agent_id,
      serviceId: intent.service_id,
      asset: intent.asset,
      amount: parseAmount(intent.amount),
      purpose: intent.purpose,
      clientRef: intent.client_ref,
    }),
  );
  chain.decide({
    intentHash: hash,
    agent: "GAGENT",
    serviceId: intent.service_id,
    asset: paywall.assetSac,
    amount: parseAmount(intent.amount),
    verdict: "Approved",
    reasonCode: "Ok",
    destination: PAY_TO,
    settled: true,
  });
  const payload: PaymentPayload = { x402Version: 2, accepted: req, payload: { decision_id: DID, intent } };
  return encodeHeader(payload);
}

const price = { serviceId: SERVICE, price: "0.05", description: "Forecast" };

describe("AegisPaywall.handle", () => {
  it("challenges, then serves once for a settled Approved decision", async () => {
    const chain = fakeChain();
    const paywall = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: chain });
    const first = await paywall.handle("/forecast/hanoi", price, undefined);
    expect(first.kind).toBe("challenge");
    const header = first.headers["payment-required"]!;
    const req = decodeHeader<PaymentRequired>(header)!.accepts[0]!;
    expect(req).toMatchObject({ scheme: "aegis", amount: "500000", payTo: PAY_TO, extra: { service_id: SERVICE, asset_id: TESTNET_USDC } });

    const paid = await paywall.handle("/forecast/hanoi", price, answer(paywall, chain, header));
    expect(paid).toMatchObject({ kind: "paid", payment: { decisionId: DID, payer: "GAGENT", amount: "500000" } });
    const receipt = decodeHeader<SettlementResponse>((paid as { headers: Record<string, string> }).headers["payment-response"]);
    expect(receipt?.transaction).toBe("ef".repeat(32));
  });

  it("refuses a decision that is not Approved, with a fresh challenge", async () => {
    const chain = fakeChain({ verdict: "Rejected", reasonCode: "CapExceeded", settled: false });
    const paywall = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: chain });
    const first = await paywall.handle("/forecast/hanoi", price, undefined);
    const r = await paywall.handle("/forecast/hanoi", price, answer(paywall, chain, first.headers["payment-required"]!));
    expect(r).toMatchObject({ kind: "challenge", status: 402, reason: "decision_rejected_CapExceeded" });
  });

  it("will not accept a payment for one resource on another", async () => {
    const chain = fakeChain();
    const paywall = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: chain });
    const first = await paywall.handle("/forecast/hanoi", price, undefined);
    const r = await paywall.handle("/forecast/paris", price, answer(paywall, chain, first.headers["payment-required"]!));
    expect(r).toMatchObject({ kind: "challenge", reason: "challenge_for_another_resource" });
  });

  it("checkBindings refuses to start when the contract pays someone else", async () => {
    const ok = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: fakeChain() });
    await expect(ok.checkBindings([SERVICE])).resolves.toBeUndefined();
    const other = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: fakeChain({}, "GSOMEONEELSE") });
    await expect(other.checkBindings([SERVICE])).rejects.toThrow(/pays acme-weather to GSOMEONEELSE/);
    const unbound = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: fakeChain({}, null) });
    await expect(unbound.checkBindings([SERVICE])).rejects.toThrow(/not bound/);
  });
});

describe("AegisPaywall.middleware on node:http", () => {
  it("gates priced paths, passes free ones, and exposes the payment", async () => {
    const chain = fakeChain();
    const paywall = new AegisPaywall({ contractId: CONTRACT, payTo: PAY_TO, reader: chain });
    const gate = paywall.middleware((req) => (req.url?.startsWith("/forecast/") ? price : undefined));
    const server = createServer((req, res) =>
      gate(req, res, () => {
        const p = (req as { aegisPayment?: { payer: string } }).aegisPayment;
        res.end(JSON.stringify({ ok: true, payer: p?.payer ?? null }));
      }),
    );
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${base}/free`)).json()).toEqual({ ok: true, payer: null });
      const first = await fetch(`${base}/forecast/hanoi?units=c`);
      expect(first.status).toBe(402);
      const sig = answer(paywall, chain, first.headers.get("payment-required")!);
      const paid = await fetch(`${base}/forecast/hanoi?units=c`, { headers: { "payment-signature": sig } });
      expect(paid.status).toBe(200);
      expect(await paid.json()).toEqual({ ok: true, payer: "GAGENT" });
      expect(paid.headers.get("payment-response")).toBeTruthy();
      const replay = await fetch(`${base}/forecast/hanoi`, { headers: { "payment-signature": sig } });
      expect(replay.status).toBe(402);
    } finally {
      server.close();
    }
  });
});
