/**
 * 🔑 INVARIANT: this file reads PUBLIC LEDGER DATA from Horizon. It never touches
 * the AEGIS API.
 *
 * It sits beside `./chain.ts` rather than inside it because that file's invariant is
 * narrower and worth keeping literally true: everything there is a Soroban RPC read of
 * the authorization contract. The rule both files serve is §6.3 — the evidence must be
 * reproducible "independently of the AEGIS database" — and Horizon is Stellar
 * infrastructure, not an AEGIS service. A reviewer can issue every request below from a
 * browser tab with no relationship to this project.
 *
 * WHY A SCAN, AND NOT A STORED HASH
 *
 * The contract records THAT a decision settled; it never records WHICH transaction did
 * it. The AEGIS database could hand the console a `settlement_tx_hash`, but the reviewer
 * would then be trusting the party under review to name its own receipt.
 *
 * In Phase 2 the contract pays (DECISIONS.md #11): a settlement is one successful
 * `settle(decision_id, destination)` invocation, and the decision id is an ARGUMENT of
 * that call, readable from Horizon's operation record. So the console searches the
 * history of the account the money must reach — the decision's bound destination, read
 * from the contract — for that call, instead of being told the answer. A Soroban
 * invocation cannot carry a memo (DECISIONS.md #12), so the memo commitment travels in
 * the `settled_event` the contract publishes; `./chain.ts` reads that event for each
 * transaction found here. It is the same evidence `aegis-verify-settlement` checks.
 *
 * WHAT A MISS DOES NOT MEAN
 *
 * `Decision.settled` is the authoritative settlement flag and it comes from the contract.
 * A scan that finds nothing NEVER downgrades that flag — it only means no matching
 * transaction was found in the window scanned, and the caller reports the scope it
 * actually covered. Two matches is not an error here either: the contract refuses a
 * second settle (AlreadySettled), so two would be a finding, and the UI must show both
 * rather than pick one.
 */

import { scValToNative, xdr } from "@aegis/bindings";
import { env } from "./env.js";
import type { Hex32 } from "./chain.js";

/** Horizon paginates at 200; settlements are recent, so `order=desc` finds them on page 1. */
const PAGE = 200;
/** 5 × 200 = the last 1000 operations per account. A bounded page walk, not an unbounded one. */
const MAX_PAGES = 5;

export interface SettlementPayment {
  from: string;
  to: string;
  /** Horizon's decimal string, e.g. "12.5000000". */
  amount: string;
  assetCode: string;
  assetIssuer: string;
}

export interface SettlementMatch {
  hash: string;
  createdAt: string;
  /** The account that submitted the call. settle() is permissionless, so this proves nothing by itself. */
  sourceAccount: string;
  /** The `destination` argument the caller passed; the contract refuses it unless it is the bound account. */
  destinationArg: string;
  /** The transfer the invocation made. Null when Horizon reported none, or more than one. */
  payment: SettlementPayment | null;
}

/**
 * `not-found` carries `exhaustive`: false means a page cap was hit before the account's
 * history ran out, so the absence proves nothing and the UI has to say so.
 */
export type SettlementScan =
  | { status: "found"; matches: readonly SettlementMatch[]; scanned: readonly string[] }
  | { status: "not-found"; scanned: readonly string[]; exhaustive: boolean }
  | { status: "unconfigured" }
  | { status: "unavailable"; message: string };

/** What the search needs from the decision, all of it read from the contract. */
export interface SettlementTarget {
  decisionId: Hex32;
  /** The decision's bound destination, or null for a decision that carries none. */
  destination: string | null;
}

class HorizonUnavailable extends Error {}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const hexOf = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function getJson(url: string): Promise<unknown | "not-found"> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new HorizonUnavailable(
      `${env.horizonUrl} could not be reached: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // 404 is an ANSWER — "no such account on this network" — not an outage.
  if (res.status === 404) return "not-found";
  if (!res.ok) throw new HorizonUnavailable(`${env.horizonUrl} responded HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new HorizonUnavailable(`${env.horizonUrl} returned a body that is not JSON`);
  }
}

export interface SettleCall {
  contractId: string;
  fn: string;
  decisionId: Hex32;
  destination: string;
}

/**
 * Decode `settle(decision_id, destination)` out of Horizon's `parameters`: the contract
 * address, the function symbol, then the two arguments, each a base64 ScVal. Null for
 * anything that is not a two-argument call with a 32-byte first argument.
 */
export function decodeSettleCall(op: Record<string, unknown>): SettleCall | null {
  const params = op["parameters"];
  if (!Array.isArray(params) || params.length !== 4) return null;
  try {
    const [c, f, id, dest] = params.map((p) =>
      scValToNative(xdr.ScVal.fromXDR(str(asRecord(p)?.["value"]), "base64")),
    );
    if (!(id instanceof Uint8Array) || id.length !== 32) return null;
    return { contractId: String(c), fn: String(f), decisionId: hexOf(id), destination: String(dest) };
  } catch {
    return null;
  }
}

/** The single SAC transfer of an invocation, or null if Horizon reports none or several. */
function paymentOf(op: Record<string, unknown>): SettlementPayment | null {
  const changes = op["asset_balance_changes"];
  if (!Array.isArray(changes)) return null;
  const transfers = changes.map(asRecord).filter((c) => c !== null && c["type"] === "transfer");
  if (transfers.length !== 1) return null;
  const t = transfers[0]!;
  return {
    from: str(t["from"]),
    to: str(t["to"]),
    amount: str(t["amount"]),
    assetCode: str(t["asset_code"]),
    assetIssuer: str(t["asset_issuer"]),
  };
}

/**
 * Walk the recent operation history of the decision's bound destination (plus any
 * configured settlement accounts) and collect every SUCCESSFUL `settle()` call on this
 * contract whose `decision_id` argument is this decision.
 *
 * Horizon has no index by contract argument, so "on the network" is approximated by "in
 * the history of the account the payment must reach". `scanned` is returned so the page
 * can state that scope rather than imply the whole ledger was searched.
 */
export async function findSettlement(target: SettlementTarget): Promise<SettlementScan> {
  const accounts = [
    ...new Set([...(target.destination ? [target.destination] : []), ...env.settlementAccounts]),
  ];
  if (accounts.length === 0) return { status: "unconfigured" };

  const found = new Map<string, SettlementMatch>();
  const scanned: string[] = [];
  let exhaustive = true;

  try {
    for (const account of accounts) {
      scanned.push(account);
      let url =
        `${env.horizonUrl}/accounts/${account}/operations` +
        `?limit=${PAGE}&order=desc&include_failed=false`;

      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) {
          exhaustive = false;
          break;
        }
        const body = await getJson(url);
        // An account with no history on this network. Nothing to scan, nothing wrong.
        if (body === "not-found") break;

        const records = asRecord(asRecord(body)?.["_embedded"])?.["records"];
        if (!Array.isArray(records)) {
          throw new HorizonUnavailable(`${env.horizonUrl} returned no operation records`);
        }
        for (const raw of records) {
          const r = asRecord(raw);
          // A failed invocation moved no money. Linking it would present a refusal
          // (DestinationMismatch, AlreadySettled) as a receipt.
          if (r === null || r["type"] !== "invoke_host_function") continue;
          if (r["transaction_successful"] !== true) continue;
          const call = decodeSettleCall(r);
          if (call === null || call.fn !== "settle" || call.contractId !== env.contractId) continue;
          if (call.decisionId !== target.decisionId) continue;
          const hash = str(r["transaction_hash"]);
          // One settlement is in BOTH the payee's and the treasury's history.
          if (found.has(hash)) continue;
          found.set(hash, {
            hash,
            createdAt: str(r["created_at"]),
            sourceAccount: str(r["source_account"]),
            destinationArg: call.destination,
            payment: paymentOf(r),
          });
        }
        if (records.length < PAGE) break;

        const href = asRecord(asRecord(asRecord(body)?.["_links"])?.["next"])?.["href"];
        if (typeof href !== "string") break;
        url = href;
      }
    }
  } catch (e) {
    if (e instanceof HorizonUnavailable) return { status: "unavailable", message: e.message };
    throw e;
  }

  if (found.size === 0) return { status: "not-found", scanned, exhaustive };

  const matches = [...found.values()].sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  return { status: "found", matches, scanned };
}
