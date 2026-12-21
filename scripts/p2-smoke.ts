/**
 * One end-to-end Phase 2 payment, as an outside agent would make it.
 *
 *   GATEWAY_URL=http://localhost:8787 pnpm tsx scripts/p2-smoke.ts [amount]
 *
 * The agent key comes from AGENT_1_SECRET, or from the agent-1 entry of the local
 * .env AGENT_SECRETS. It is used here, in the agent's process, and is never sent.
 */
import { readFileSync } from "node:fs";
import { AegisAgent } from "../packages/sdk/src/index.js";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
);
const AGENT_1 = "GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH";
const secret = process.env.AGENT_1_SECRET ?? (JSON.parse(env.AGENT_SECRETS ?? "{}") as Record<string, string>)[AGENT_1];
if (!secret) throw new Error("no agent-1 secret");

const agent = new AegisAgent({
  gatewayUrl: process.env.GATEWAY_URL ?? "http://localhost:8787",
  apiKey: env.AEGIS_WRITE_KEY!,
  agentId: "agent-1",
  secretKey: secret,
  contractId: env.CONTRACT_ID,
});

async function main(): Promise<void> {
  const amount = process.argv[2] ?? "1.5";
  const t0 = Date.now();
  const r = await agent.authorize({
    serviceId: "openai-api",
    asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    amount,
    purpose: "phase 2 smoke test",
    clientRef: `smoke-${Date.now()}`,
  });
  console.log(JSON.stringify({ verdict: r.verdict, reason: r.reasonCode, decision_id: r.decisionId, destination: r.destination, tx: r.txHash, ms: Date.now() - t0 }));
  if (r.verdict === "Approved") {
    const s = await agent.waitForSettlement(r.decisionId);
    console.log(JSON.stringify({ settled: s.settled, after_ms: Date.now() - t0 }));
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
