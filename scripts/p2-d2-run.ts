/**
 * SOW 2, Deliverable 2 evidence run: 20 paid calls through x402, 5 of which the
 * policy must refuse.
 *
 *   GATEWAY_URL=http://localhost:8787 PAID_API_URL=http://localhost:8788 \
 *     pnpm exec tsx scripts/p2-d2-run.ts
 *
 * The gateway runs with its in-process settlement worker and no agent keys; the
 * paid API runs from apps/paid-api. Both agents' keys live only in this harness.
 *
 *   15 served: agent-1 buys 14 quotes, agent-2 buys 1
 *    5 refused: agent-1 asks for 2 reports priced above its per-intent cap
 *               (CapExceeded), 2 premium feeds sold under a service it is not
 *               whitelisted for (ServiceNotAllowed); the owner revokes agent-2,
 *               whose next call is refused (AgentRevoked)
 *
 * For every refusal the run also checks that no money moved (provider balance) and
 * presents the refused decision to the API anyway, to show it serves no data.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { AegisAgent, PaymentRefusedError } from "../packages/sdk/src/index.js";
import { Keypair } from "../packages/bindings/src/index.js";
import { formatAmount } from "../packages/canonical/src/index.js";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
) as Record<string, string>;
const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8787";
const API = process.env.PAID_API_URL ?? "http://localhost:8788";
const CONTRACT = env.CONTRACT_ID!;
const AGENT_1 = "GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH";
const PROVIDER = Keypair.fromSecret(env.PROVIDER_SECRET!).publicKey();
const OUT = "evidence/p2-d2";

const mk = (agentId: string, secretKey: string) =>
  new AegisAgent({ gatewayUrl: GATEWAY, apiKey: env.AEGIS_WRITE_KEY!, agentId, secretKey, contractId: CONTRACT });
const agent1 = mk("agent-1", (JSON.parse(env.AGENT_SECRETS ?? "{}") as Record<string, string>)[AGENT_1]!);
const agent2 = mk("agent-2", env.AGENT_2_SECRET!);

mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/run.ndjson`, "");
const log = (row: Record<string, unknown>) => appendFileSync(`${OUT}/run.ndjson`, JSON.stringify(row) + "\n");

async function providerUsdc(): Promise<string> {
  const j = (await (await fetch(`https://horizon-testnet.stellar.org/accounts/${PROVIDER}`)).json()) as {
    balances: { asset_code?: string; balance: string }[];
  };
  return j.balances.find((b) => b.asset_code === "USDC")?.balance ?? "0";
}

interface Plan {
  n: number;
  who: AegisAgent;
  whoId: string;
  path: string;
  expect: "served" | "refused";
  why: string;
}

async function call(p: Plan): Promise<void> {
  const before = await providerUsdc();
  const t0 = Date.now();
  try {
    const r = await p.who.fetchPaid(`${API}${p.path}`, {}, { maxPrice: "100" });
    const body = (await r.response.json()) as Record<string, unknown>;
    const row = {
      kind: "call",
      n: p.n,
      agent: p.whoId,
      path: p.path,
      expect: p.expect,
      why: p.why,
      outcome: r.response.status === 200 ? "served" : `http_${r.response.status}`,
      http: r.response.status,
      decision_id: r.payment?.decisionId ?? null,
      price: r.payment?.amount ?? null,
      pay_to: r.payment?.payTo ?? null,
      settlement_tx: r.payment?.settlement?.transaction ?? null,
      payer: r.payment?.settlement?.payer ?? null,
      data: body,
      provider_before: before,
      provider_after: await providerUsdc(),
      ms: Date.now() - t0,
    };
    log(row);
    console.log(`#${p.n} ${p.whoId} ${p.path} -> ${row.outcome} ${row.price ?? ""} ${row.ms}ms`);
  } catch (e) {
    if (!(e instanceof PaymentRefusedError)) throw e;
    // Present the refused decision to the API anyway: it must not serve.
    const probe = await probeWithRefusedDecision(p, e.decisionId);
    const row = {
      kind: "call",
      n: p.n,
      agent: p.whoId,
      path: p.path,
      expect: p.expect,
      why: p.why,
      outcome: "refused",
      verdict: e.verdict,
      reason_code: e.reasonCode,
      decision_id: e.decisionId,
      provider_before: before,
      provider_after: await providerUsdc(),
      probe,
      ms: Date.now() - t0,
    };
    log(row);
    console.log(`#${p.n} ${p.whoId} ${p.path} -> refused ${e.verdict}/${e.reasonCode}; probe ${probe.http} ${probe.reason}`);
  }
}

/**
 * Try to get the data anyway. Take a fresh challenge, have the agent obtain a
 * decision for exactly that challenge (the policy refuses it again, on chain),
 * and present it with the matching intent. Nonce, price, service and intent
 * hash all line up, so the verdict is the only thing the API can refuse on.
 */
async function probeWithRefusedDecision(p: Plan, firstDecisionId: string) {
  const first = await fetch(`${API}${p.path}`);
  const required = JSON.parse(Buffer.from(first.headers.get("payment-required")!, "base64").toString()) as {
    accepts: { extra: { nonce: string; service_id: string; asset_id: string }; amount: string }[];
  };
  const req = required.accepts[0]!;
  const intent = {
    serviceId: req.extra.service_id,
    asset: req.extra.asset_id,
    amount: formatAmount(BigInt(req.amount)),
    purpose: `x402 probe ${p.path}`,
    clientRef: req.extra.nonce,
  };
  const d = await p.who.authorize(intent);
  const payload = {
    x402Version: 2,
    accepted: req,
    payload: {
      decision_id: d.decisionId,
      intent: {
        agent_id: p.whoId,
        service_id: intent.serviceId,
        asset: intent.asset,
        amount: intent.amount,
        purpose: intent.purpose,
        client_ref: intent.clientRef,
      },
    },
  };
  const res = await fetch(`${API}${p.path}`, {
    headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
  });
  const again = res.headers.get("payment-required");
  const reason = again
    ? (JSON.parse(Buffer.from(again, "base64").toString()) as { error?: string }).error
    : (await res.text()).slice(0, 80);
  return {
    first_decision_id: firstDecisionId,
    probe_decision_id: d.decisionId,
    probe_verdict: d.verdict,
    probe_reason_code: d.reasonCode,
    probe_tx: d.txHash,
    http: res.status,
    reason: reason ?? null,
    served_data: res.status === 200,
  };
}

function revokeAgent2(): string {
  const agent2 = Keypair.fromSecret(env.AGENT_2_SECRET!).publicKey();
  const out = execFileSync(
    "stellar",
    ["contract", "invoke", "--id", CONTRACT, "--network", "testnet", "--source-account", env.OWNER_SECRET!, "--", "revoke_agent", "--agent", agent2],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return out.trim();
}

async function main(): Promise<void> {
  log({ kind: "start", contract: CONTRACT, provider: PROVIDER, provider_usdc: await providerUsdc(), at: new Date().toISOString(), gateway: GATEWAY, api: API });
  const symbols = ["XLM", "BTC", "ETH", "SOL", "USDC", "EURC", "ADA", "DOT", "ATOM", "LINK", "AVAX", "MATIC", "ARB", "OP"];
  let n = 0;
  const plans: Plan[] = [];
  for (const s of symbols.slice(0, 7)) plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: `/v1/quote/${s}`, expect: "served", why: "within policy" });
  plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: "/v1/report/MARKETS", expect: "refused", why: "price 60 above per-intent cap 50 (CapExceeded)" });
  plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: "/v1/premium/XLM", expect: "refused", why: "aegis-premium-api not whitelisted (ServiceNotAllowed)" });
  for (const s of symbols.slice(7)) plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: `/v1/quote/${s}`, expect: "served", why: "within policy" });
  plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: "/v1/report/DEFI", expect: "refused", why: "price 60 above per-intent cap 50 (CapExceeded)" });
  plans.push({ n: ++n, who: agent1, whoId: "agent-1", path: "/v1/premium/BTC", expect: "refused", why: "aegis-premium-api not whitelisted (ServiceNotAllowed)" });
  plans.push({ n: ++n, who: agent2, whoId: "agent-2", path: "/v1/quote/XLM", expect: "served", why: "agent-2 active, within policy" });

  for (const p of plans) await call(p);

  const revoked = revokeAgent2();
  log({ kind: "revoke", agent: "agent-2", cli_output: revoked, at: new Date().toISOString() });
  console.log("owner revoked agent-2");
  await call({ n: ++n, who: agent2, whoId: "agent-2", path: "/v1/quote/BTC", expect: "refused", why: "agent-2 revoked (AgentRevoked)" });

  log({ kind: "end", provider_usdc: await providerUsdc(), at: new Date().toISOString() });
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
