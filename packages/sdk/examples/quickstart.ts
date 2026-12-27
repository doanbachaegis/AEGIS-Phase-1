/**
 * AEGIS quickstart: from no key to a governed, paid API call on Stellar testnet.
 *
 *   AEGIS_GATEWAY_URL=...  AEGIS_API_KEY=...  AEGIS_AGENT_ID=my-agent \
 *   PAID_API_URL=...  pnpm --filter @aegis/sdk exec tsx examples/quickstart.ts
 *
 * Set AEGIS_AGENT_SECRET to reuse a key; without it a new one is generated and
 * printed once. Store it: the agent_id is bound to that key for good.
 */
import { AegisAgent, PaymentRefusedError } from "../src/index.js";

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`set ${name}`);
  return v;
};

async function main(): Promise<void> {
  let secretKey = process.env.AEGIS_AGENT_SECRET;
  if (!secretKey) {
    const k = AegisAgent.generateKey();
    secretKey = k.secretKey;
    console.log(`new agent key ${k.address}\n  AEGIS_AGENT_SECRET=${k.secretKey}\n  (keep it; it is not stored anywhere else)`);
  }

  const agent = new AegisAgent({
    gatewayUrl: need("AEGIS_GATEWAY_URL"),
    apiKey: need("AEGIS_API_KEY"),
    agentId: need("AEGIS_AGENT_ID"),
    secretKey,
  });

  // 1. The contract checks the agent's signature against its account: create it.
  console.log("account:", await agent.fundOnTestnet());

  // 2. Enroll: the gateway registers the pilot policy for this key on chain.
  const enrolled = await agent.enroll();
  console.log("enroll:", enrolled.outcome, enrolled.register_tx ?? "");

  // 3. Call a paid API. It answers 402; the SDK asks AEGIS for a decision, waits
  //    for the contract to settle it, and retries with proof of payment.
  const url = `${need("PAID_API_URL").replace(/\/+$/, "")}/v1/quote/XLM`;
  try {
    const t0 = Date.now();
    const r = await agent.fetchPaid(url, {}, { maxPrice: "0.50" });
    console.log(`HTTP ${r.response.status} in ${Date.now() - t0} ms`);
    console.log("data:", await r.response.json());
    if (r.payment) {
      console.log("decision:", r.payment.decisionId);
      console.log("paid", r.payment.amount, "USDC to", r.payment.payTo);
      console.log("settlement tx:", r.payment.settlement?.transaction);
    }
  } catch (e) {
    if (e instanceof PaymentRefusedError) {
      // The policy said no. Nothing was paid; the refusal is on chain too.
      console.log(`refused: ${e.verdict} ${e.reasonCode} (decision ${e.decisionId})`);
      return;
    }
    throw e;
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
