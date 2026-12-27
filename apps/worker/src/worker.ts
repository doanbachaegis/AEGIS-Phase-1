/**
 * The settlement worker (Phase 2, D1).
 *
 * It closes the last manual step in Phase 1: an Approved decision used to wait
 * for someone to run the executor CLI. The worker watches the contract's own
 * events for decisions that are Approved and unsettled, and calls `settle()`.
 *
 * ═══ WHY THIS IS SAFE TO RUN UNATTENDED ═══
 *
 * Phase 1's executor needed a journal, precomputed hashes and a max_time proof,
 * because the money moved in a classic payment the contract never saw: a
 * rebuilt transaction after a timeout could pay twice. In Phase 2 the contract
 * moves the money itself, in the same invocation that sets `settled`, and a
 * second `settle()` traps with `AlreadySettled`. So:
 *
 * - **No double payment is possible**, whatever this process does. Retrying is
 *   always safe; the contract is the idempotency key.
 * - **The timeout reconciliation carried over from Phase 1** is therefore just
 *   "re-read the decision": if it reads settled, the earlier attempt landed; if
 *   not, it did not, and trying again cannot double-pay.
 * - **Nothing the worker reads from events is trusted.** Events only nominate
 *   candidates. Every attempt starts by re-reading the decision from contract
 *   storage, and the destination passed to `settle()` comes from that read.
 */
import { Verdict } from "@aegis/bindings";
import type { DecisionSeen, SettleOutcome, WorkerChain, WorkerDecision } from "./chain.js";

export interface WorkerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** One finished settlement, as the evidence run reports it. */
export interface SettlementRecord {
  decisionId: string;
  destination: string;
  amountStroops: string;
  txHash: string;
  ledger: number;
  /** Close time of the ledger that made the decision payable (authorize or resolve). */
  approvedAt: number | undefined;
  settledAt: number;
  /** settledAt - approvedAt, in seconds. Undefined if the approval was not observed. */
  latencySeconds: number | undefined;
}

export interface WorkerOptions {
  chain: WorkerChain;
  log: WorkerLogger;
  /** Ledgers to look back on the first scan, so a restart picks up what it missed. */
  lookbackLedgers?: number;
  /** Attempts before a decision is parked and reported instead of retried. */
  maxAttempts?: number;
  onSettled?(record: SettlementRecord): void;
  now?: () => number;
}

interface Candidate {
  decisionId: string;
  approvedAt: number | undefined;
  attempts: number;
  /** Unix seconds before which it is not retried. */
  notBefore: number;
}

/** Contract errors after which the decision will never be payable: drop it. */
const FINAL_REFUSALS = new Set(["NotApproved", "AgentRevoked", "DecisionNotFound"]);

export class SettlementWorker {
  private cursor: string | undefined;
  private readonly candidates = new Map<string, Candidate>();
  private readonly parked = new Map<string, string>();
  private readonly chain: WorkerChain;
  private readonly log: WorkerLogger;
  private readonly now: () => number;
  private readonly lookback: number;
  private readonly maxAttempts: number;

  constructor(private readonly opts: WorkerOptions) {
    this.chain = opts.chain;
    this.log = opts.log;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.lookback = opts.lookbackLedgers ?? 17_280; // ~24h at ~5s a ledger
    this.maxAttempts = opts.maxAttempts ?? 8;
  }

  /** Decisions waiting to be settled, for /health and for tests. */
  get queue(): string[] {
    return [...this.candidates.keys()];
  }

  /** Decisions the worker gave up on, with the reason. They need a human. */
  get parkedDecisions(): ReadonlyMap<string, string> {
    return this.parked;
  }

  /** Nominate a decision directly, e.g. from an operator command. */
  nominate(decisionId: string, approvedAt?: number): void {
    if (!this.candidates.has(decisionId)) {
      this.candidates.set(decisionId, { decisionId, approvedAt, attempts: 0, notBefore: 0 });
    }
  }

  /** One scan of new events, then one pass over the queue. */
  async tick(): Promise<SettlementRecord[]> {
    await this.scan();
    return this.drain();
  }

  private async scan(): Promise<void> {
    let page;
    if (this.cursor) {
      page = await this.chain.decisionEvents({ cursor: this.cursor });
    } else {
      const latest = await this.chain.latestLedger();
      page = await this.chain.decisionEvents({ startLedger: Math.max(1, latest - this.lookback) });
    }
    for (const seen of page.seen) this.observe(seen);
    if (page.cursor) this.cursor = page.cursor;
  }

  private observe(seen: DecisionSeen): void {
    const d = seen.decision;
    if (d.verdict === Verdict.Approved && !d.settled) {
      const existing = this.candidates.get(d.decisionId);
      if (!existing) {
        this.candidates.set(d.decisionId, {
          decisionId: d.decisionId,
          approvedAt: seen.ledgerClosedAt,
          attempts: 0,
          notBefore: 0,
        });
        this.log.info(
          { event: "worker.candidate", decision_id: d.decisionId, via: seen.kind, ledger: seen.ledger },
          "approved decision queued for settlement",
        );
      } else if (existing.approvedAt === undefined) {
        existing.approvedAt = seen.ledgerClosedAt;
      }
    } else if (seen.kind === "resolved") {
      // An owner rejection, or a re-judgement that failed: no longer payable.
      this.candidates.delete(d.decisionId);
    }
  }

  private async drain(): Promise<SettlementRecord[]> {
    const done: SettlementRecord[] = [];
    // Sequential on purpose: one fee account, one sequence number at a time.
    for (const c of [...this.candidates.values()]) {
      if (c.notBefore > this.now()) continue;
      const record = await this.attempt(c);
      if (record) done.push(record);
    }
    return done;
  }

  private finish(c: Candidate): void {
    this.candidates.delete(c.decisionId);
  }

  private park(c: Candidate, reason: string): void {
    this.finish(c);
    this.parked.set(c.decisionId, reason);
    this.log.error({ event: "worker.parked", decision_id: c.decisionId, reason }, "settlement needs a human");
  }

  private retryLater(c: Candidate, reason: string): void {
    c.attempts += 1;
    if (c.attempts >= this.maxAttempts) return this.park(c, `gave up after ${c.attempts} attempts: ${reason}`);
    c.notBefore = this.now() + Math.min(300, 5 * 2 ** (c.attempts - 1));
    this.log.warn(
      { event: "worker.retry", decision_id: c.decisionId, attempts: c.attempts, reason },
      "settlement will be retried",
    );
  }

  private async attempt(c: Candidate): Promise<SettlementRecord | undefined> {
    // Re-read first, always. The event only nominated this decision.
    let d: WorkerDecision;
    try {
      d = await this.chain.getDecision(c.decisionId);
    } catch (e) {
      this.retryLater(c, `re-read failed: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    if (d.settled) {
      // Reconciliation: an earlier attempt (ours or anyone's) already landed.
      this.log.info({ event: "worker.already_settled", decision_id: c.decisionId }, "decision already settled on chain");
      this.finish(c);
      return undefined;
    }
    if (d.verdict !== Verdict.Approved) {
      this.finish(c);
      return undefined;
    }
    if (!d.destination) {
      this.park(c, "approved decision carries no destination");
      return undefined;
    }

    const outcome: SettleOutcome = await this.chain.settle(d.decisionId, d.destination);
    switch (outcome.kind) {
      case "settled": {
        this.finish(c);
        const record: SettlementRecord = {
          decisionId: d.decisionId,
          destination: d.destination,
          amountStroops: d.amount.toString(),
          txHash: outcome.txHash,
          ledger: outcome.ledger,
          approvedAt: c.approvedAt,
          settledAt: outcome.ledgerClosedAt,
          latencySeconds: c.approvedAt === undefined ? undefined : outcome.ledgerClosedAt - c.approvedAt,
        };
        this.log.info(
          {
            event: "worker.settled",
            decision_id: d.decisionId,
            tx_hash: outcome.txHash,
            ledger: outcome.ledger,
            destination: d.destination,
            amount_stroops: record.amountStroops,
            latency_seconds: record.latencySeconds ?? null,
          },
          "decision settled",
        );
        this.opts.onSettled?.(record);
        return record;
      }
      case "refused":
        if (outcome.error === "AlreadySettled") {
          this.finish(c);
        } else if (FINAL_REFUSALS.has(outcome.error)) {
          this.log.warn(
            { event: "worker.refused", decision_id: d.decisionId, contract_error: outcome.error },
            "contract refused the settlement; dropping it",
          );
          this.finish(c);
        } else {
          // TreasuryNotSet, DestinationMismatch, or an allowance/balance trap: fixable by
          // the owner, so keep it visible and retry with backoff.
          this.retryLater(c, `contract refused: ${outcome.error}`);
        }
        return undefined;
      case "unknown":
        // Do NOT assume either way. The next attempt re-reads the decision first.
        this.retryLater(c, `outcome unknown${outcome.txHash ? ` for ${outcome.txHash}` : ""}: ${outcome.detail}`);
        return undefined;
    }
  }
}

/** Run `tick()` forever until `signal` aborts. Errors in one tick never stop the loop. */
export async function runWorker(
  worker: SettlementWorker,
  log: WorkerLogger,
  opts: { intervalMs: number; signal?: AbortSignal },
): Promise<void> {
  while (!opts.signal?.aborted) {
    try {
      await worker.tick();
    } catch (e) {
      log.error({ event: "worker.tick_failed", err: e instanceof Error ? e.message : String(e) }, "worker tick failed");
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, opts.intervalMs);
      opts.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
