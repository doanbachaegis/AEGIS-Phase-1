#!/usr/bin/env node
/**
 * Standalone settlement worker.
 *
 *   node apps/worker/dist/cli.js            # run forever
 *   node apps/worker/dist/cli.js --once     # one scan + one pass, then exit (evidence runs)
 *
 * The gateway starts the same worker in-process when WORKER_SECRET is set, so a
 * one-service deployment needs nothing else. Run only one worker per contract:
 * two are harmless (the contract refuses the second settle) but waste fees.
 */
import { RpcWorkerChain } from "./chain.js";
import { loadWorkerConfig } from "./config.js";
import { SettlementWorker, runWorker, type WorkerLogger } from "./worker.js";

const line =
  (level: string) =>
  (obj: Record<string, unknown>, msg: string): void => {
    console.log(JSON.stringify({ level, time: new Date().toISOString(), msg, ...obj }));
  };
const log: WorkerLogger = { info: line("info"), warn: line("warn"), error: line("error") };

async function main(): Promise<void> {
  const config = loadWorkerConfig();
  if (!config) throw new Error("WORKER_SECRET is required");
  const chain = new RpcWorkerChain(config);
  const worker = new SettlementWorker({ chain, log, lookbackLedgers: config.lookbackLedgers });
  log.info(
    { event: "worker.start", contract_id: config.contractId, fee_payer: config.worker.publicKey() },
    "settlement worker starting",
  );
  if (process.argv.includes("--once")) {
    const done = await worker.tick();
    log.info({ event: "worker.once", settled: done.length, queued: worker.queue.length }, "one pass done");
    return;
  }
  const ac = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => ac.abort());
  await runWorker(worker, log, { intervalMs: config.intervalMs, signal: ac.signal });
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
