/** The provider reads the contract directly. No gateway, no AEGIS database. */
import { Buffer } from "node:buffer";
import { Client, Errors, Verdict, ReasonCode, rpc, xdr } from "@aegis/bindings";
import { toHex } from "@aegis/canonical";
import type { DecisionReader, OnChainDecision } from "./verify.js";

export interface RpcDecisionReaderOptions {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /** Any funded account: simulations need a source, nothing is signed. */
  readAs: string;
}

export class RpcDecisionReader implements DecisionReader {
  private readonly server: rpc.Server;
  private readonly client: Client;

  constructor(private readonly opts: RpcDecisionReaderOptions) {
    const allowHttp = opts.rpcUrl.startsWith("http://");
    this.server = new rpc.Server(opts.rpcUrl, { allowHttp });
    this.client = new Client({
      contractId: opts.contractId,
      networkPassphrase: opts.networkPassphrase,
      rpcUrl: opts.rpcUrl,
      allowHttp,
      publicKey: opts.readAs,
      errorTypes: Errors,
    });
  }

  async getDecision(decisionId: string): Promise<OnChainDecision | undefined> {
    const tx = await this.client.get_decision({ decision_id: Buffer.from(decisionId, "hex") });
    const sim = tx.simulation;
    if (sim && rpc.Api.isSimulationError(sim)) {
      if (/Error\(Contract, #6\)/.test(sim.error)) return undefined; // DecisionNotFound
      throw new Error(sim.error);
    }
    const r = tx.result;
    if (r.isErr()) {
      if (r.unwrapErr().message === "DecisionNotFound") return undefined;
      throw new Error(r.unwrapErr().message);
    }
    const d = r.unwrap();
    return {
      intentHash: toHex(new Uint8Array(d.intent_hash)),
      agent: d.agent,
      serviceId: d.service_id,
      asset: d.asset,
      amount: BigInt(d.amount),
      verdict: Verdict[d.verdict] ?? String(d.verdict),
      reasonCode: ReasonCode[d.reason_code] ?? String(d.reason_code),
      destination: d.destination ?? undefined,
      settled: d.settled,
      ledgerSeq: d.ledger_seq,
    };
  }

  /** The settle() transaction, from the contract's `settled_event` (topics: name, agent, decision_id). */
  async settlementTx(decisionId: string, fromLedger?: number): Promise<string | undefined> {
    // Start at the decision's own ledger: settle() can only come after it. A start
    // far in the past is not an error, but the RPC scans a bounded range per call
    // and answers with zero events and a cursor, so follow the cursor a few pages.
    const latest = (await this.server.getLatestLedger()).sequence;
    const filters: rpc.Api.EventFilter[] = [
        {
          type: "contract" as const,
          contractIds: [this.opts.contractId],
          topics: [
            [
              xdr.ScVal.scvSymbol("settled_event").toXDR("base64"),
              "*",
              xdr.ScVal.scvBytes(Buffer.from(decisionId, "hex")).toXDR("base64"),
            ],
          ],
        },
      ];
    let res = await this.server.getEvents({
      startLedger: Math.max(1, fromLedger ?? latest - 17_280),
      filters,
      limit: 10,
    });
    for (let page = 0; page < 8 && res.events.length === 0 && res.cursor; page++) {
      res = await this.server.getEvents({ cursor: res.cursor, filters, limit: 10 });
    }
    return res.events[0]?.txHash;
  }

  /** The destination the contract has bound to `serviceId`. */
  async boundDestination(serviceId: string): Promise<string | undefined> {
    const tx = await this.client.get_service({ service_id: serviceId });
    return tx.result ?? undefined;
  }
}
