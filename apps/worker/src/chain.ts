/**
 * Everything the worker asks of the network, behind one interface so the
 * scheduling logic in `worker.ts` is testable without a ledger.
 *
 * The worker holds a key, but the key has no spending power: `settle()` pays from
 * the treasury's SAC allowance to the destination bound in the decision, and it is
 * permissionless. The key only pays the transaction fee.
 */
import { Buffer } from "node:buffer";
import {
  Client,
  Errors,
  Keypair,
  Verdict,
  contract,
  rpc,
  scValToNative,
  xdr,
  type Decision,
} from "@aegis/bindings";
import { toHex } from "@aegis/canonical";

/** The decision fields the worker acts on, normalized. */
export interface WorkerDecision {
  decisionId: string;
  agent: string;
  amount: bigint;
  verdict: Verdict;
  destination: string | undefined;
  settled: boolean;
  ledgerSeq: number;
}

/** A decision event seen on the contract: authorize() or resolve() produced this state. */
export interface DecisionSeen {
  decision: WorkerDecision;
  /** The ledger the event was emitted in, and its close time (unix seconds). */
  ledger: number;
  ledgerClosedAt: number;
  kind: "decision" | "resolved";
}

export interface EventPage {
  seen: DecisionSeen[];
  /** Pass back as `cursor` to continue after the last event read. */
  cursor: string | undefined;
  latestLedger: number;
}

export type SettleOutcome =
  | { kind: "settled"; txHash: string; ledger: number; ledgerClosedAt: number }
  /** A contract error: the decision is not payable as asked. Final for this decision. */
  | { kind: "refused"; error: string; code: number }
  /** The network did not give a final answer. Re-read the decision before retrying. */
  | { kind: "unknown"; detail: string; txHash?: string | undefined };

export interface WorkerChain {
  /** Contract events from `startLedger` (first call) or after `cursor`. */
  decisionEvents(from: { startLedger: number } | { cursor: string }): Promise<EventPage>;
  latestLedger(): Promise<number>;
  getDecision(decisionId: string): Promise<WorkerDecision>;
  settle(decisionId: string, destination: string): Promise<SettleOutcome>;
}

const CONTRACT_ERROR = /Error\(Contract, #(\d+)\)/;

export function normalize(d: Decision): WorkerDecision {
  return {
    decisionId: toHex(new Uint8Array(d.decision_id)),
    agent: d.agent,
    amount: BigInt(d.amount),
    verdict: d.verdict,
    destination: d.destination ?? undefined,
    settled: d.settled,
    ledgerSeq: d.ledger_seq,
  };
}

const EVENT_NAMES: Record<string, DecisionSeen["kind"]> = {
  decision_event: "decision",
  resolved_event: "resolved",
};

export interface RpcWorkerChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /** Fee payer only. */
  worker: Keypair;
  txTimeoutSeconds: number;
}

export class RpcWorkerChain implements WorkerChain {
  private readonly server: rpc.Server;
  private readonly signer: contract.KeypairSigner;

  constructor(private readonly opts: RpcWorkerChainOptions) {
    this.server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith("http://") });
    this.signer = new contract.KeypairSigner(opts.worker, opts.networkPassphrase);
  }

  private client(): Client {
    return new Client({
      contractId: this.opts.contractId,
      networkPassphrase: this.opts.networkPassphrase,
      rpcUrl: this.opts.rpcUrl,
      allowHttp: this.opts.rpcUrl.startsWith("http://"),
      publicKey: this.signer.address,
      signTransaction: this.signer,
      errorTypes: Errors,
    });
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  async decisionEvents(from: { startLedger: number } | { cursor: string }): Promise<EventPage> {
    const filters = [{ type: "contract" as const, contractIds: [this.opts.contractId] }];
    const res =
      "cursor" in from
        ? await this.server.getEvents({ cursor: from.cursor, filters, limit: 200 })
        : await this.server.getEvents({ startLedger: from.startLedger, filters, limit: 200 });
    const seen: DecisionSeen[] = [];
    for (const ev of res.events) {
      const name = ev.topic[0];
      if (!name || name.switch() !== xdr.ScValType.scvSymbol()) continue;
      const kind = EVENT_NAMES[name.sym().toString()];
      if (!kind) continue;
      const data = scValToNative(ev.value) as { decision?: Decision };
      if (!data?.decision) continue;
      seen.push({
        decision: normalize(data.decision),
        ledger: ev.ledger,
        ledgerClosedAt: Math.floor(Date.parse(ev.ledgerClosedAt) / 1000),
        kind,
      });
    }
    return { seen, cursor: res.cursor || res.events.at(-1)?.id, latestLedger: res.latestLedger };
  }

  async getDecision(decisionId: string): Promise<WorkerDecision> {
    const tx = await this.client().get_decision({ decision_id: Buffer.from(decisionId, "hex") });
    const sim = tx.simulation;
    if (sim && rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const r = tx.result;
    if (r.isErr()) throw new Error(`get_decision: ${r.unwrapErr().message}`);
    return normalize(r.unwrap());
  }

  async settle(decisionId: string, destination: string): Promise<SettleOutcome> {
    let txHash: string | undefined;
    try {
      const tx = await this.client().settle(
        { decision_id: Buffer.from(decisionId, "hex"), destination },
        { timeoutInSeconds: this.opts.txTimeoutSeconds },
      );
      const sim = tx.simulation;
      if (sim && rpc.Api.isSimulationError(sim)) {
        const m = CONTRACT_ERROR.exec(sim.error);
        if (m?.[1]) {
          const code = Number(m[1]);
          return { kind: "refused", code, error: Errors[code as keyof typeof Errors]?.message ?? `#${code}` };
        }
        return { kind: "unknown", detail: `simulation failed: ${sim.error}` };
      }
      const watcher = new (class extends contract.Watcher {
        override onSubmitted(response?: { hash?: string }): void {
          if (response?.hash) txHash = response.hash;
        }
        override onProgress(): void {}
      })();
      const sent = await tx.signAndSend({ watcher });
      const response = sent.getTransactionResponse;
      if (!response || response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        return { kind: "unknown", detail: `ended ${response?.status ?? "unobserved"}`, txHash };
      }
      return {
        kind: "settled",
        txHash: sent.sendTransactionResponse?.hash ?? txHash ?? "",
        ledger: response.ledger,
        ledgerClosedAt: Number(response.createdAt),
      };
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      const m = CONTRACT_ERROR.exec(text);
      if (m?.[1]) {
        const code = Number(m[1]);
        return { kind: "refused", code, error: Errors[code as keyof typeof Errors]?.message ?? `#${code}` };
      }
      return { kind: "unknown", detail: text, txHash };
    }
  }
}
