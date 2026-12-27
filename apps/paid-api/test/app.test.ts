import { describe, expect, it } from "vitest";
import { decodeHeader, type DecisionReader, type PaymentRequired } from "@aegis/provider";
import { buildApp } from "../src/app.js";

const reader: DecisionReader = { getDecision: async () => undefined, settlementTx: async () => undefined };
const app = () =>
  buildApp(
    {
      contractId: "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO",
      payTo: "GBOPBEPXCSWMB6JLBN7XEDTPROJH2JWK3ZN2YLAXBU3WCQI4BU2XOXAF",
      assetId: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      products: [{ name: "quote", description: "Synthetic quote", serviceId: "aegis-data-api", priceStroops: 500_000n }],
      challengeTtlSeconds: 300,
    },
    reader,
  );

describe("paid-api", () => {
  it("prices a product with a 402 challenge for this exact resource", async () => {
    const res = await app().inject({ method: "GET", url: "/v1/quote/xlm" });
    expect(res.statusCode).toBe(402);
    const body = decodeHeader<PaymentRequired>(res.headers["payment-required"] as string)!;
    expect(body.resource.url).toBe("/v1/quote/XLM");
    expect(body.accepts[0]).toMatchObject({ scheme: "aegis", amount: "500000", extra: { service_id: "aegis-data-api" } });
  });

  it("refuses an unknown decision and does not serve", async () => {
    const a = app();
    const first = await a.inject({ method: "GET", url: "/v1/quote/XLM" });
    const req = decodeHeader<PaymentRequired>(first.headers["payment-required"] as string)!.accepts[0]!;
    const sig = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: req,
        payload: {
          decision_id: "ab".repeat(32),
          intent: { agent_id: "a", service_id: "aegis-data-api", asset: req.extra.asset_id, amount: "0.05", purpose: "p", client_ref: req.extra.nonce },
        },
      }),
    ).toString("base64");
    const res = await a.inject({ method: "GET", url: "/v1/quote/XLM", headers: { "payment-signature": sig } });
    expect(res.statusCode).toBe(402);
    expect(decodeHeader<PaymentRequired>(res.headers["payment-required"] as string)?.error).toBe("decision_not_found");
    expect((await a.inject({ method: "GET", url: "/health" })).json().served).toEqual({ paid: 0, refused: 1 });
  });

  it("404s an unknown product", async () => {
    expect((await app().inject({ method: "GET", url: "/v1/nope/x" })).statusCode).toBe(404);
  });
});
