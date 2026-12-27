import { describe, expect, it } from "vitest";
import { Verdict } from "@aegis/bindings";
import type { DecisionSeen, EventPage, SettleOutcome, WorkerChain, WorkerDecision } from "../src/chain.js";
import { SettlementWorker, type WorkerLogger } from "../src/worker.js";

const MERCHANT = "GMERCHANT";
const quiet: WorkerLogger = { info() {}, warn() {}, error() {} };

const id = (n: number): string => n.toString(16).padStart(64, "0");

function decision(n: number, over: Partial<WorkerDecision> = {}): WorkerDecision {
  return {
    decisionId: id(n),
    agent: "GAGENT",
    amount: 10_000_000n,
    verdict: Verdict.Approved,
    destination: MERCHANT,
    settled: false,
    ledgerSeq: 100,
    ...over,
  };
}

/**
 * A contract stand-in with the one property that matters: settle() is atomic and
 * refuses a second call. `script` can make the next settle() calls misbehave.
 */
class FakeChain implements WorkerChain {
  decisions = new Map<string, WorkerDecision>();
  events: DecisionSeen[] = [];
  payments: { decisionId: string; destination: string }[] = [];
  settleCalls = 0;
  script: ("lose-response" | "network-down")[] = [];
  private served = 0;

  emit(d: WorkerDecision, kind: DecisionSeen["kind"] = "decision", at = 1_000): void {
    this.decisions.set(d.decisionId, { ...d });
    this.events.push({ decision: { ...d }, ledger: 100, ledgerClosedAt: at, kind });
  }

  async latestLedger(): Promise<number> {
    return 200;
  }

  async decisionEvents(): Promise<EventPage> {
    const seen = this.events.slice(this.served);
    this.served = this.events.length;
    return { seen, cursor: `c${this.served}`, latestLedger: 200 };
  }

  async getDecision(decisionId: string): Promise<WorkerDecision> {
    const d = this.decisions.get(decisionId);
    if (!d) throw new Error("DecisionNotFound");
    return { ...d };
  }

  async settle(decisionId: string, destination: string): Promise<SettleOutcome> {
    this.settleCalls += 1;
    const step = this.script.shift();
    if (step === "network-down") return { kind: "unknown", detail: "connection reset" };
    const d = this.decisions.get(decisionId)!;
    if (d.verdict !== Verdict.Approved) return { kind: "refused", code: 10, error: "NotApproved" };
    if (d.settled) return { kind: "refused", code: 9, error: "AlreadySettled" };
    if (d.destination !== destination) return { kind: "refused", code: 13, error: "DestinationMismatch" };
    d.settled = true;
    this.payments.push({ decisionId, destination });
    if (step === "lose-response") return { kind: "unknown", detail: "timed out waiting", txHash: "abc" };
    return { kind: "settled", txHash: `tx-${decisionId.slice(-4)}`, ledger: 101, ledgerClosedAt: 1_012 };
  }
}

const make = (chain: FakeChain, now = () => 10_000) =>
  new SettlementWorker({ chain, log: quiet, now });

describe("SettlementWorker", () => {
  it("settles an approved decision to its bound destination and reports the latency", async () => {
    const chain = new FakeChain();
    chain.emit(decision(1));
    const done = await make(chain).tick();
    expect(chain.payments).toEqual([{ decisionId: id(1), destination: MERCHANT }]);
    expect(done).toHaveLength(1);
    expect(done[0]!.latencySeconds).toBe(12);
  });

  it("ignores rejected, escalated and already-settled decisions", async () => {
    const chain = new FakeChain();
    chain.emit(decision(1, { verdict: Verdict.Rejected, destination: undefined }));
    chain.emit(decision(2, { verdict: Verdict.RequiresApproval }));
    chain.emit(decision(3, { settled: true }));
    await make(chain).tick();
    expect(chain.settleCalls).toBe(0);
  });

  it("picks up an escalation once the owner approves it", async () => {
    const chain = new FakeChain();
    const w = make(chain);
    chain.emit(decision(4, { verdict: Verdict.RequiresApproval }));
    await w.tick();
    chain.emit(decision(4), "resolved", 1_050);
    const done = await w.tick();
    expect(chain.payments).toHaveLength(1);
    expect(done[0]!.approvedAt).toBe(1_050);
  });

  it("re-reads the chain before paying, so a stale event cannot cause a payment", async () => {
    const chain = new FakeChain();
    chain.emit(decision(5));
    chain.decisions.get(id(5))!.settled = true; // settled by someone else since the event
    await make(chain).tick();
    expect(chain.settleCalls).toBe(0);
  });

  it("pays from the decision's own destination, never from the event", async () => {
    const chain = new FakeChain();
    chain.emit(decision(6));
    chain.events[0]!.decision.destination = "GATTACKER"; // a forged event body
    await make(chain).tick();
    expect(chain.payments).toEqual([{ decisionId: id(6), destination: MERCHANT }]);
  });

  it("reconciles a lost response by re-reading, and never pays twice", async () => {
    let now = 10_000;
    const chain = new FakeChain();
    chain.script = ["lose-response"];
    chain.emit(decision(7));
    const w = make(chain, () => now);
    await w.tick();
    expect(chain.payments).toHaveLength(1);
    expect(w.queue).toEqual([id(7)]);
    now += 60;
    await w.tick();
    expect(chain.payments).toHaveLength(1);
    expect(chain.settleCalls).toBe(1);
    expect(w.queue).toEqual([]);
  });

  it("retries after a network failure that moved nothing", async () => {
    let now = 10_000;
    const chain = new FakeChain();
    chain.script = ["network-down"];
    chain.emit(decision(8));
    const w = make(chain, () => now);
    await w.tick();
    expect(chain.payments).toHaveLength(0);
    now += 60;
    await w.tick();
    expect(chain.payments).toHaveLength(1);
  });

  it("drops a decision the owner rejected while it was queued", async () => {
    const chain = new FakeChain();
    const w = make(chain);
    chain.emit(decision(9));
    chain.script = ["network-down"];
    await w.tick();
    chain.emit(decision(9, { verdict: Verdict.Rejected }), "resolved");
    await w.tick();
    expect(w.queue).toEqual([]);
    expect(chain.payments).toHaveLength(0);
  });

  it("parks a decision after repeated failures instead of retrying forever", async () => {
    let now = 10_000;
    const chain = new FakeChain();
    chain.script = Array(20).fill("network-down");
    chain.emit(decision(10));
    const w = new SettlementWorker({ chain, log: quiet, now: () => now, maxAttempts: 3 });
    for (let i = 0; i < 5; i++) {
      await w.tick();
      now += 1_000;
    }
    expect(w.parkedDecisions.has(id(10))).toBe(true);
    expect(chain.settleCalls).toBe(3);
  });
});
