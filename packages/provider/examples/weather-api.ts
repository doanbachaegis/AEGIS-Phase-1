/**
 * A paid API in one file: GET /forecast/:city costs 0.05 USDC per call, paid
 * through AEGIS. Everything else is free.
 *
 *   AEGIS_CONTRACT_ID=C...  PAY_TO=G...  SERVICE_ID=acme-weather \
 *   pnpm --filter @aegis/provider exec tsx examples/weather-api.ts
 *
 * PAY_TO is your Stellar account. The AEGIS team binds SERVICE_ID to it on the
 * contract; until then the server refuses to start, because no agent could pay it.
 */
import { createServer } from "node:http";
import { AegisPaywall, type PaidCall } from "../src/index.js";

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};

async function main(): Promise<void> {
  const serviceId = need("SERVICE_ID");
  const paywall = new AegisPaywall({ contractId: need("AEGIS_CONTRACT_ID"), payTo: need("PAY_TO") });
  await paywall.checkBindings([serviceId]);

  const gate = paywall.middleware((req) =>
    req.url?.startsWith("/forecast/") ? { serviceId, price: "0.05", description: "One forecast" } : undefined,
  );

  const server = createServer((req, res) =>
    gate(req, res, (err) => {
      if (err) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: "payment_check_failed" }));
      }
      const payment = (req as { aegisPayment?: PaidCall }).aegisPayment;
      if (payment) console.log(`paid: ${payment.amount} stroops from ${payment.payer}, settle tx ${payment.settlementTx}`);
      res.setHeader("content-type", "application/json");
      const city = decodeURIComponent((req.url ?? "/").split("?")[0]!.split("/")[2] ?? "");
      res.end(JSON.stringify(payment ? { city, forecast: "sunny", high_c: 31 } : { ok: true, paid_endpoints: ["/forecast/:city"] }));
    }),
  );
  const port = Number(process.env.PORT ?? 8790);
  server.listen(port, () => console.log(`listening on :${port}`));
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
