/**
 * Onboard a pilot API provider (SOW 2, D3), owner side. Dry run unless --apply.
 *
 *   pnpm exec tsx scripts/p2-onboard-provider.ts --service acme-weather \
 *     --account G... --name "Acme Weather" [--apply]
 *
 *   1. checks the provider's account exists and trusts testnet USDC (a SAC
 *      transfer to a classic account needs the trustline)
 *   2. set_service(service, account) on the contract, unless already bound
 *   3. publishes the binding in services.json (the verifier checks it)
 *   4. whitelists the service in every enrolled pilot agent's policy
 *   5. prints the gateway's new ENROLL_SERVICES, so agents enrolling later get it too
 *
 * Needs OWNER_SECRET in .env. Commit services.json afterwards.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
) as Record<string, string>;
const argv = process.argv.slice(2);
const opt = (f: string, d?: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const APPLY = argv.includes("--apply");
const SERVICE = opt("--service");
const ACCOUNT = opt("--account");
const NAME = opt("--name", SERVICE);
const GATEWAY = opt("--gateway", "https://aegis-phase2-production.up.railway.app")!;
const CONTRACT = env.CONTRACT_ID!;
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

if (!SERVICE || !ACCOUNT || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(SERVICE) || !/^G[A-Z2-7]{55}$/.test(ACCOUNT)) {
  console.error("usage: --service <lowercase-id> --account <G...> [--name <display>] [--apply]");
  process.exit(2);
}

const contract = (fn: string, args: string[], send: boolean): string =>
  execFileSync(
    "stellar",
    ["contract", "invoke", "--id", CONTRACT, "--network", "testnet", "--source-account", env.OWNER_SECRET!,
      ...(send ? [] : ["--send=no"]), "--", fn, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const step = (msg: string) => console.log(`${APPLY ? "" : "[dry run] "}${msg}`);

async function main(): Promise<void> {
  // 1. account and trustline
  const res = await fetch(`https://horizon-testnet.stellar.org/accounts/${ACCOUNT}`);
  if (!res.ok) throw new Error(`${ACCOUNT} does not exist on testnet; fund it first (friendbot)`);
  const balances = ((await res.json()) as { balances: { asset_code?: string; asset_issuer?: string }[] }).balances;
  if (!balances.some((b) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER)) {
    throw new Error(`${ACCOUNT} has no trustline to USDC:${USDC_ISSUER}; the provider must add it before payments can reach them`);
  }
  console.log(`account ${ACCOUNT}: exists, trusts testnet USDC`);

  // 2. on-chain binding
  const bound = contract("get_service", ["--service_id", SERVICE!], false).replace(/"/g, "");
  if (bound === ACCOUNT) console.log(`contract already binds ${SERVICE} to ${ACCOUNT}`);
  else if (bound && bound !== "null") throw new Error(`contract binds ${SERVICE} to ${bound}; refusing to move an existing binding`);
  else {
    step(`set_service ${SERVICE} -> ${ACCOUNT}`);
    if (APPLY) contract("set_service", ["--service_id", SERVICE!, "--destination", ACCOUNT!], true);
  }

  // 3. publish
  const reg = JSON.parse(readFileSync("services.json", "utf8")) as {
    registry_version: number;
    updated_at: string;
    services: { service_id: string; display_name: string; destination: string; destination_alias: string; active: boolean }[];
  };
  const row = reg.services.find((s) => s.service_id === SERVICE);
  if (row?.destination === ACCOUNT) console.log(`services.json already publishes ${SERVICE}`);
  else {
    step(`services.json: publish ${SERVICE} -> ${ACCOUNT}`);
    if (APPLY) {
      reg.services = reg.services.filter((s) => s.service_id !== SERVICE);
      reg.services.push({ service_id: SERVICE!, display_name: NAME!, destination: ACCOUNT!, destination_alias: `pilot-provider-${SERVICE}`, active: true });
      reg.registry_version += 1;
      reg.updated_at = new Date().toISOString().slice(0, 10);
      writeFileSync("services.json", JSON.stringify(reg, null, 2) + "\n");
    }
  }

  // 4. pilot agents
  const table = (await (await fetch(`${GATEWAY}/v1/agents`)).json()) as {
    contract_id: string;
    agents: { agent_id: string; address: string; source: string }[];
    enrollment: { allowed_services?: string[] };
  };
  if (table.contract_id !== CONTRACT) throw new Error(`${GATEWAY} serves another contract`);
  for (const a of table.agents.filter((x) => x.source === "enrolled")) {
    const policy = JSON.parse(contract("get_policy", ["--agent", a.address], false)) as { allowed_services: string[] };
    if (policy.allowed_services.includes(SERVICE!)) continue;
    policy.allowed_services = [...policy.allowed_services, SERVICE!];
    step(`set_policy ${a.agent_id}: allow ${policy.allowed_services.join(", ")}`);
    if (APPLY) contract("set_policy", ["--policy", JSON.stringify(policy)], true);
  }

  // 5. agents enrolling later
  const services = [...new Set([...(table.enrollment.allowed_services ?? []), SERVICE!])];
  console.log(`\nset on the gateway so new pilot agents get it too:\n  railway variables --service aegis-phase2 --set ENROLL_SERVICES=${services.join(",")}`);
  if (!APPLY) console.log("\nnothing changed; re-run with --apply");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
