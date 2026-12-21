/**
 * A sample data API that sells per call to AI agents over x402, and accepts only
 * AEGIS-governed payments (SOW 2, D2).
 *
 *   GET /v1/:product/:item   priced per product; 402 until paid
 *   GET /health
 *
 * The data is synthetic on purpose: the point is the payment gate, not the feed.
 */
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { formatAmount } from "@aegis/canonical";
import { ChallengeBook, verifyPayment, type DecisionReader } from "./verify.js";
import {
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  HEADER_SIGNATURE,
  NETWORK,
  SCHEME,
  X402_VERSION,
  decodeHeader,
  encodeHeader,
  type PaymentPayload,
  type PaymentRequired,
  type SettlementResponse,
} from "./x402.js";

export interface Product {
  /** URL segment: GET /v1/<name>/<item> */
  name: string;
  description: string;
  /** The AEGIS service_id this product is sold under. */
  serviceId: string;
  /** Price per call, stroops. */
  priceStroops: bigint;
  /** Must equal the contract's binding for serviceId; checked at boot. */
  payTo: string;
}

export interface PaidApiConfig {
  contractId: string;
  /** "CODE:ISSUER" */
  assetId: string;
  assetSac: string;
  products: Product[];
  challengeTtlSeconds: number;
}

export function buildApp(cfg: PaidApiConfig, chain: DecisionReader, now = () => Math.floor(Date.now() / 1000)): FastifyInstance {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  const book = new ChallengeBook();
  const served = { paid: 0, refused: 0 };

  const products = new Map(cfg.products.map((p) => [p.name, p]));

  app.get("/health", async () => ({
    ok: true,
    contract: cfg.contractId,
    scheme: SCHEME,
    products: cfg.products.map((p) => ({
      path: `/v1/${p.name}/:item`,
      service_id: p.serviceId,
      price: formatAmount(p.priceStroops),
      pay_to: p.payTo,
    })),
    served,
  }));

  app.get<{ Params: { product: string; item: string } }>("/v1/:product/:item", async (req, reply) => {
    const product = products.get(req.params.product);
    if (!product) return reply.code(404).send({ error: "no_such_product", products: [...products.keys()] });
    const item = req.params.item.toUpperCase();
    const resource = `/v1/${product.name}/${item}`;
    const header = req.headers[HEADER_SIGNATURE];
    const challenge = (error?: string) => {
      const nonce = randomBytes(16).toString("hex");
      const body: PaymentRequired = {
        x402Version: X402_VERSION,
        ...(error ? { error } : {}),
        resource: { url: resource, description: `${product.description}: ${item}`, mimeType: "application/json" },
        accepts: [
          {
            scheme: SCHEME,
            network: NETWORK,
            amount: product.priceStroops.toString(),
            asset: cfg.assetSac,
            payTo: product.payTo,
            maxTimeoutSeconds: cfg.challengeTtlSeconds,
            extra: { contract: cfg.contractId, service_id: product.serviceId, asset_id: cfg.assetId, nonce },
          },
        ],
      };
      book.issue({ requirements: body.accepts[0]!, resource, expiresAt: now() + cfg.challengeTtlSeconds });
      return reply.code(402).header(HEADER_REQUIRED, encodeHeader(body)).send({});
    };

    if (typeof header !== "string") return challenge();

    const payment = decodeHeader<PaymentPayload>(header);
    const v = await verifyPayment(payment, resource, book, chain, now());
    if (!v.ok) {
      served.refused += 1;
      req.log.warn({ event: "x402.refused", reason: v.reason }, "payment not accepted");
      if (v.status === 402) return challenge(v.reason);
      return reply.code(v.status).send({ error: v.reason });
    }

    served.paid += 1;
    const settlement: SettlementResponse = {
      success: true,
      transaction: v.settlementTx ?? "",
      network: NETWORK,
      payer: v.decision.agent,
      amount: v.decision.amount.toString(),
      extensions: { aegis: { decision_id: payment!.payload.decision_id, contract: cfg.contractId } },
    };
    req.log.info(
      { event: "x402.served", decision_id: payment!.payload.decision_id, settlement_tx: v.settlementTx ?? null, payer: v.decision.agent },
      "paid call served",
    );
    return reply
      .header(HEADER_RESPONSE, encodeHeader(settlement))
      .send({ product: product.name, item, value: syntheticValue(item), as_of: new Date().toISOString(), synthetic: true });
  });

  return app;
}

/** Deterministic per symbol and minute, clearly labelled synthetic. */
function syntheticValue(item: string): string {
  let h = 0;
  for (const c of item + Math.floor(Date.now() / 60_000)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (10 + (h % 9_000) / 100).toFixed(2);
}
