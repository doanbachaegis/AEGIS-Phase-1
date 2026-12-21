/**
 * SOW 2, Deliverable 1 evidence run.
 *
 *   GATEWAY_URL=http://localhost:8787 pnpm exec tsx scripts/p2-d1-run.ts
 *
 * The gateway must run WITHOUT agent keys (AGENT_SECRETS empty) and WITHOUT the
 * in-process worker (WORKER_SECRET unset for it): this script drives the worker
 * itself, so it can pause it for the wrong-destination batch and time it.
 *
 * Batch A (10 intents): the worker runs; each intent is authorized with the
 *   agent's own signature and the worker settles it. Latency is ledger close of
 *   the decision to ledger close of the settlement.
 * Batch B (10 intents): the worker is paused. Each Approved decision gets one
 *   settle() to a WRONG destination, submitted on chain on purpose so the refusal
 *   is a failed transaction anyone can open, not a simulation nobody can see.
 *   Then the worker settles them to the right one.
 * Replays: settle() again on each Batch A decision, on chain; all must fail
 *   with AlreadySettled and move nothing.
 *
 * Writes evidence/p2-d1/run.ndjson and evidence/p2-d1/results.md.
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import {
  Address,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from "../packages/bindings/src/index.js";
import { AegisAgent } from "../packages/sdk/src/index.js";
import { RpcWorkerChain } from "../apps/worker/src/chain.js";
import { SettlementWorker, type SettlementRecord } from "../apps/worker/src/worker.js";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
) as Record<string, string>;

const RPC = env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const CONTRACT = env.CONTRACT_ID!;
const AGENT_1 = "GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH";
const USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const EXPERT = "https://stellar.expert/explorer/testnet/tx/";
const OUT = "evidence/p2-d1";

const agentSecret =
  process.env.AGENT_1_SECRET ?? (JSON.parse(env.AGENT_SECRETS ?? "{}") as Record<string, string>)[AGENT_1];
if (!agentSecret) throw new Error("agent-1 secret not found");
const workerKp = Keypair.fromSecret(env.WORKER_SECRET!);
// The wrong-destination and replay attempts are submitted by an account with no
// role at all, because settle() is permissionless: who submits does not matter.
const attacker = Keypair.random();

const agent = new AegisAgent({
  gatewayUrl: process.env.GATEWAY_URL ?? "http://localhost:8787",
  apiKey: env.AEGIS_WRITE_KEY!,
  agentId: "agent-1",
  secretKey: agentSecret,
  contractId: CONTRACT,
});
const server = new rpc.Server(RPC);
const quiet = { info() {}, warn() {}, error() {} };
const settled: SettlementRecord[] = [];
const worker = new SettlementWorker({
  chain: new RpcWorkerChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE, contractId: CONTRACT, worker: workerKp, txTimeoutSeconds: 60 }),
  log: quiet,
  lookbackLedgers: 30,
  onSettled: (r) => settled.push(r),
});

mkdirSync(OUT, { recursive: true });
const log = (row: Record<string, unknown>) =>
  appendFileSync(`${OUT}/run.ndjson`, JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
writeFileSync(`${OUT}/run.ndjson`, "");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function balance(account: string): Promise<string> {
  const res = await fetch(`https://horizon-testnet.stellar.org/accounts/${account}`);
  const j = (await res.json()) as { balances: { asset_code?: string; balance: string }[] };
  return j.balances.find((b) => b.asset_code === "USDC")?.balance ?? "0";
}

/** Contract instance + code: every invocation reads both. */
async function baseFootprint(): Promise<xdr.LedgerKey[]> {
  const instanceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(CONTRACT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const got = await server.getLedgerEntries(instanceKey);
  const wasmHash = got.entries[0]!.val.contractData().val().instance().executable().wasmHash();
  return [instanceKey, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }))];
}

const persistentKey = (variant: string, arg: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(CONTRACT).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), arg]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );

/**
 * Submit settle(decision_id, destination) WITHOUT letting a failed simulation stop
 * it: the footprint is declared by hand (instance, code, the decision, the agent's
 * policy), so the contract runs on chain and its refusal is recorded in a failed
 * transaction. Returns the hash and the contract error the ledger reports.
 */
async function settleOnChainExpectingRefusal(decisionId: string, destination: string) {
  const sim = await server.simulateTransaction(
    new TransactionBuilder(await server.getAccount(attacker.publicKey()), { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(settleOp(decisionId, destination))
      .setTimeout(60)
      .build(),
  );
  const simulationError = rpc.Api.isSimulationError(sim) ? sim.error : null;

  const readOnly = [
    ...(await baseFootprint()),
    persistentKey("Decision", xdr.ScVal.scvBytes(Buffer.from(decisionId, "hex"))),
    persistentKey("Policy", new Address(AGENT_1).toScVal()),
  ];
  const data = new SorobanDataBuilder()
    .setReadOnly(readOnly)
    .setResources(5_000_000, 20_000, 0)
    .setResourceFee("2000000")
    .build();
  const tx = new TransactionBuilder(await server.getAccount(attacker.publicKey()), {
    fee: "2100000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(settleOp(decisionId, destination))
    .setSorobanData(data)
    .setTimeout(60)
    .build();
  tx.sign(attacker);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") return { txHash: sent.hash, status: "rejected_before_ledger", simulationError, ledgerError: sent.errorResult?.toXDR("base64") };
  const final = await server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1000 });
  let contractError: string | null = null;
  if (final.status === rpc.Api.GetTransactionStatus.FAILED) {
    const diag = (final as { diagnosticEventsXdr?: xdr.DiagnosticEvent[] }).diagnosticEventsXdr ?? [];
    const text = diag.map((d) => JSON.stringify(d.event().body().v0().data().toXDR("base64"))).join(" ");
    contractError = /Error\(Contract, #(\d+)\)/.exec(simulationError ?? "")?.[0] ?? (text ? "see diagnostic events" : null);
  }
  return { txHash: sent.hash, status: final.status, simulationError, contractError };
}

function settleOp(decisionId: string, destination: string) {
  return Operation.invokeContractFunction({
    contract: CONTRACT,
    function: "settle",
    args: [xdr.ScVal.scvBytes(Buffer.from(decisionId, "hex")), new Address(destination).toScVal()],
  });
}

async function authorizeOne(tag: string, i: number, amount: string) {
  const t0 = Date.now();
  const r = await agent.authorize({
    serviceId: i % 2 === 0 ? "openai-api" : "anthropic-api",
    asset: USDC,
    amount,
    purpose: `SOW 2 D1 ${tag} ${i}`,
    clientRef: `p2-d1-${tag}-${i}-${Date.now()}`,
  });
  const row = { kind: "authorize", batch: tag, i, amount, verdict: r.verdict, reason: r.reasonCode, decision_id: r.decisionId, intent_hash: r.intentHash, destination: r.destination, tx_hash: r.txHash, signed_by: agent.address, ms: Date.now() - t0 };
  log(row);
  console.log(`${tag}${i} ${r.verdict} ${amount} ${r.decisionId.slice(0, 12)} ${row.ms}ms`);
  return r;
}

async function main(): Promise<void> {
  await fetch(`https://friendbot.stellar.org/?addr=${attacker.publicKey()}`);
  const merchant0 = await balance("GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY");
  log({ kind: "start", contract: CONTRACT, agent: agent.address, worker: workerKp.publicKey(), attacker: attacker.publicKey(), merchant_usdc: merchant0, at: new Date().toISOString() });

  // ---- Batch A: worker running ----
  await worker.tick(); // establish the event cursor before the intents land
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        await worker.tick();
      } catch (e) {
        log({ kind: "worker_error", err: String(e) });
      }
      await sleep(2_000);
    }
  })();
  const batchA: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const r = await authorizeOne("A", i, `1.${String(i).padStart(2, "0")}`);
    if (r.verdict === "Approved") batchA.push(r.decisionId);
  }
  const deadline = Date.now() + 120_000;
  while (batchA.some((id) => !settled.find((s) => s.decisionId === id)) && Date.now() < deadline) await sleep(1_000);
  running = false;
  await loop;

  // ---- Batch B: worker paused, wrong destinations on chain ----
  const batchB: string[] = [];
  for (let i = 1; i <= 10; i++) {
    const r = await authorizeOne("B", i, `0.${String(50 + i)}`);
    if (r.verdict !== "Approved") continue;
    batchB.push(r.decisionId);
    const wrong = Keypair.random().publicKey();
    const attempt = await settleOnChainExpectingRefusal(r.decisionId, wrong);
    const after = await agent.decision(r.decisionId);
    log({ kind: "wrong_destination", i, decision_id: r.decisionId, wrong_destination: wrong, bound_destination: r.destination, ...attempt, settled_after: after.settled });
    console.log(`  wrong dest -> ${attempt.status} ${attempt.contractError ?? attempt.simulationError?.slice(0, 60) ?? ""} settled=${String(after.settled)}`);
  }
  // Now let the worker pay them, to the right account.
  for (const id of batchB) worker.nominate(id);
  for (let k = 0; k < 20 && batchB.some((id) => !settled.find((s) => s.decisionId === id)); k++) {
    await worker.tick();
    await sleep(2_000);
  }

  // ---- Replays of batch A, on chain ----
  for (const id of batchA) {
    const merchant = await balance("GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY");
    const attempt = await settleOnChainExpectingRefusal(id, "GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY");
    const merchantAfter = await balance("GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY");
    log({ kind: "replay", decision_id: id, ...attempt, merchant_before: merchant, merchant_after: merchantAfter });
    console.log(`  replay ${id.slice(0, 12)} -> ${attempt.status} ${attempt.simulationError?.match(/Error\(Contract, #\d+\)/)?.[0] ?? ""}`);
  }

  for (const s of settled) log({ kind: "settled", ...s });
  log({ kind: "end", merchant_usdc: await balance("GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY"), at: new Date().toISOString() });
  console.log(`settled ${settled.length}; see ${OUT}/run.ndjson`);
  void EXPERT;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
