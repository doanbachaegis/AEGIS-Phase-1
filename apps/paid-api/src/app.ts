/**
 * A sample data API that sells per call to AI agents over x402, and accepts only
 * AEGIS-governed payments (SOW 2, D2).
 *
 *   GET /v1/:product/:item   priced per product; 402 until paid
 *   GET /health
 *
 * The data is synthetic on purpose: the point is the payment gate, not the feed.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { formatAmount } from "@aegis/canonical";
import { AegisPaywall, HEADER_SIGNATURE, SCHEME, type DecisionReader } from "@aegis/provider";

export interface Product {
  /** URL segment: GET /v1/<name>/<item> */
  name: string;
  description: string;
  /** The AEGIS service_id this product is sold under. */
  serviceId: string;
  /** Price per call, stroops. */
  priceStroops: bigint;
}

export interface PaidApiConfig {
  contractId: string;
  /** Where the contract pays every product; checked against the chain at boot. */
  payTo: string;
  /** "CODE:ISSUER" */
  assetId: string;
  products: Product[];
  challengeTtlSeconds: number;
  networkPassphrase?: string;
}

/**
 * The payment gate is @aegis/provider's AegisPaywall, exactly as an outside API
 * provider uses it; this app only adds products and synthetic data.
 */
export function buildApp(
  cfg: PaidApiConfig,
  chain: DecisionReader,
  now = () => Math.floor(Date.now() / 1000),
): FastifyInstance {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  const paywall = new AegisPaywall({
    contractId: cfg.contractId,
    payTo: cfg.payTo,
    asset: cfg.assetId,
    challengeTtlSeconds: cfg.challengeTtlSeconds,
    reader: chain,
    now,
    ...(cfg.networkPassphrase ? { networkPassphrase: cfg.networkPassphrase } : {}),
  });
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
      pay_to: cfg.payTo,
    })),
    served,
  }));

  app.get<{ Params: { product: string; item: string } }>("/v1/:product/:item", async (req, reply) => {
    const product = products.get(req.params.product);
    if (!product) return reply.code(404).send({ error: "no_such_product", products: [...products.keys()] });
    const item = req.params.item.toUpperCase();
    const header = req.headers[HEADER_SIGNATURE];
    const r = await paywall.handle(
      `/v1/${product.name}/${item}`,
      {
        serviceId: product.serviceId,
        price: formatAmount(product.priceStroops),
        description: `${product.description}: ${item}`,
      },
      typeof header === "string" ? header : undefined,
    );
    reply.headers(r.headers);
    if (r.kind !== "paid") {
      if (r.kind === "error" || r.reason) {
        served.refused += 1;
        req.log.warn({ event: "x402.refused", reason: r.kind === "error" ? r.body.error : r.reason }, "payment not accepted");
      }
      return reply.code(r.status).send(r.body);
    }
    served.paid += 1;
    req.log.info(
      { event: "x402.served", decision_id: r.payment.decisionId, settlement_tx: r.payment.settlementTx ?? null, payer: r.payment.payer },
      "paid call served",
    );
    return reply.send({ product: product.name, item, value: syntheticValue(item), as_of: new Date().toISOString(), synthetic: true });
  });

  return app;
}

/** Deterministic per symbol and minute, clearly labelled synthetic. */
function syntheticValue(item: string): string {
  let h = 0;
  for (const c of item + Math.floor(Date.now() / 60_000)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (10 + (h % 9_000) / 100).toFixed(2);
}
