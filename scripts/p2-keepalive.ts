/**
 * Report, and on request extend, everything on the ledger that a running pilot
 * depends on and that can expire. Background: apps/gateway/src/expiry.ts.
 *
 *   pnpm exec tsx scripts/p2-keepalive.ts                       # report only
 *   pnpm exec tsx scripts/p2-keepalive.ts --extend              # extend entries under --days
 *   pnpm exec tsx scripts/p2-keepalive.ts --renew-allowance     # re-approve the treasury allowance
 *
 * Options: --days N (target lifetime, default 120), --gateway URL (to include
 * pilot agents enrolled there; default the Phase 2 deployment).
 *
 * Extending is permissionless; WORKER_SECRET pays the fee. Renewing the allowance
 * is the treasury's own approve(), so it needs EXECUTOR_SECRET. Run it at least
 * monthly while a pilot is live; the report says how long is left.
 */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from "../packages/bindings/src/index.js";
import {
  codeKey,
  instanceKey,
  ledgersToDays,
  policyKey,
  readAllowance,
  readEntries,
  serviceKey,
  wasmHashOf,
  windowKey,
  type EntryState,
  type LabeledKey,
} from "../apps/gateway/src/expiry.js";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
) as Record<string, string>;
const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const opt = (f: string, d: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1]! : d);

const RPC = env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const CONTRACT = env.CONTRACT_ID!;
const SAC = env.USDC_SAC_ADDRESS!;
const TREASURY = env.EXECUTOR_ACCOUNT!;
const DAYS = Number(opt("--days", "120"));
const GATEWAY = opt("--gateway", "https://aegis-phase2-production.up.railway.app");
const server = new rpc.Server(RPC, { allowHttp: RPC.startsWith("http://") });

async function maxEntryTtl(): Promise<number> {
  const key = xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival() }),
  );
  const res = await server.getLedgerEntries(key);
  return res.entries[0]!.val.configSetting().stateArchivalSettings().maxEntryTtl();
}

async function agents(): Promise<string[]> {
  const out = new Set<string>(
    (JSON.parse(readFileSync("apps/gateway/registry.json", "utf8")) as { agents: { address: string }[] }).agents.map(
      (a) => a.address,
    ),
  );
  try {
    const res = await fetch(`${GATEWAY}/v1/agents`);
    const body = (await res.json()) as { contract_id: string; agents: { address: string }[] };
    if (body.contract_id === CONTRACT) body.agents.forEach((a) => out.add(a.address));
    else console.warn(`gateway ${GATEWAY} serves another contract; using registry.json agents only`);
  } catch (e) {
    console.warn(`could not read ${GATEWAY}/v1/agents (${String(e)}); using registry.json agents only`);
  }
  return [...out];
}

function services(): string[] {
  return (JSON.parse(readFileSync("services.json", "utf8")) as { services: { service_id: string }[] }).services.map(
    (s) => s.service_id,
  );
}

async function submit(op: xdr.Operation, data: xdr.SorobanTransactionData, label: string): Promise<void> {
  const payer = Keypair.fromSecret(env.WORKER_SECRET!);
  const account = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, { fee: "100000", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setSorobanData(data)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(payer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`${label}: send failed ${JSON.stringify(sent.errorResult)}`);
  const final = await server.pollTransaction(sent.hash, { attempts: 30 });
  console.log(`  ${label}: ${final.status} ${sent.hash}`);
  if (final.status !== "SUCCESS") throw new Error(`${label} ended ${final.status}`);
}

async function main(): Promise<void> {
  const latest = (await server.getLatestLedger()).sequence;
  const maxTtl = await maxEntryTtl();
  const target = Math.min(Math.round((DAYS * 86_400) / 5), maxTtl - 1);
  console.log(`contract ${CONTRACT}  latest ledger ${latest}  network max lifetime ${ledgersToDays(maxTtl)} d  target ${ledgersToDays(target)} d\n`);

  const [instance] = await readEntries(server, [{ label: "contract instance", key: instanceKey(CONTRACT) }]);
  const keys: LabeledKey[] = [];
  const hash = instance && wasmHashOf(instance);
  if (hash) keys.push({ label: "contract code (wasm)", key: codeKey(hash) });
  for (const s of services()) keys.push({ label: `service ${s}`, key: serviceKey(CONTRACT, s) });
  for (const a of await agents()) {
    keys.push({ label: `policy ${a.slice(0, 8)}...`, key: policyKey(CONTRACT, a) });
    keys.push({ label: `window ${a.slice(0, 8)}...`, key: windowKey(CONTRACT, a) });
  }
  const entries: EntryState[] = [instance!, ...(await readEntries(server, keys))];

  const row = (e: EntryState) => {
    if (e.liveUntil === undefined) return `${e.label.padEnd(34)} not on ledger`;
    const left = e.liveUntil - latest;
    return `${e.label.padEnd(34)} live until ${e.liveUntil}  ${ledgersToDays(left)} d${left < 0 ? "  EXPIRED" : left < target - 17_280 ? "  below target" : ""}`;
  };
  entries.forEach((e) => console.log(row(e)));

  const allowance = await readAllowance(server, SAC, TREASURY, CONTRACT);
  console.log(
    `\ntreasury allowance  ${allowance.amount / 10_000_000n} USDC, expires at ledger ${allowance.expirationLedger ?? "-"}` +
      ` (${allowance.daysLeft ?? "-"} d)${(allowance.daysLeft ?? -1) < 14 ? "  RENEW SOON" : ""}`,
  );

  if (flag("--extend")) {
    const expired = entries.filter((e) => e.liveUntil !== undefined && e.liveUntil < latest);
    const short = entries.filter(
      (e) => e.liveUntil !== undefined && e.liveUntil >= latest && e.liveUntil - latest < target - 17_280,
    );
    console.log(`\nrestoring ${expired.length}, extending ${short.length + expired.length} to ${ledgersToDays(target)} d`);
    for (let i = 0; i < expired.length; i += 20) {
      const batch = expired.slice(i, i + 20).map((e) => e.key);
      await submit(Operation.restoreFootprint({}), new SorobanDataBuilder().setReadWrite(batch).build(), `restore ${i / 20 + 1}`);
    }
    const toExtend = [...expired, ...short];
    for (let i = 0; i < toExtend.length; i += 20) {
      const batch = toExtend.slice(i, i + 20).map((e) => e.key);
      await submit(
        Operation.extendFootprintTtl({ extendTo: target }),
        new SorobanDataBuilder().setReadOnly(batch).build(),
        `extend ${i / 20 + 1}`,
      );
    }
  }

  if (flag("--renew-allowance")) {
    const until = latest + Math.min(target, maxTtl - 1);
    const amount = opt("--allowance", "5000000000"); // stroops: 500 USDC
    console.log(`\nrenewing allowance: ${BigInt(amount) / 10_000_000n} USDC until ledger ${until} (${ledgersToDays(until - latest)} d)`);
    execFileSync(
      "stellar",
      ["contract", "invoke", "--id", SAC, "--network", "testnet", "--source-account", env.EXECUTOR_SECRET!, "--",
        "approve", "--from", TREASURY, "--spender", CONTRACT, "--amount", amount, "--live_until_ledger", String(until)],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    const after = await readAllowance(server, SAC, TREASURY, CONTRACT);
    console.log(`  now ${after.amount / 10_000_000n} USDC until ledger ${after.expirationLedger} (${after.daysLeft} d)`);
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
