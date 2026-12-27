import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, xdr } from "@aegis/bindings";
import { decodeSettleCall, findSettlement } from "../src/horizon.js";

/**
 * The settlement link is the one value on the evidence page that is neither stored
 * on-chain nor taken from the AEGIS database — it is SEARCHED for. These tests pin the
 * two properties that make that search honest: it finds the settle() call that names
 * the decision, and it never overstates what it looked at.
 *
 * `fetch` is stubbed, so nothing here touches the network. The contract and the
 * accounts come from vitest.config.ts and are the real Phase 2 ones.
 */

const CONTRACT = "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO";
const OTHER_CONTRACT = "CBSKXOYOXTFT3OGEQ6NDJXD3UQPMVK4WMJFUTXRR5CP3IUZAJOSGQBWA";
const TREASURY = "GBZZPQQHAAABQEHRYIF7GQ4ZL2ULZVRHJNZDOR5SS3XP23DIPX5JWNY3";
const MERCHANT = "GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY";
/** Bound destination of a decision whose payee is NOT in VITE_SETTLEMENT_ACCOUNTS. */
const PROVIDER = "GBBZEPSG5UXETZSFSX7USJG6VQ2WO2F6LOKOSZ4YRSKY4XJTKH6KFPFF";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const DECISION = "2fecca8477b306042f3206daffd12e1c40c8b33c0d75f811a647ff98b8bf761e";
const OTHER_DECISION = "c51c74d5c445350d848e85fe3bb9cb1949fb73675893a09e654126bfb93b7a10";
const TX = "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666aaaa7777bbbb8888";

const b64 = (v: xdr.ScVal) => v.toXDR("base64");

/** Horizon's `parameters` for `settle(decision_id, destination)` on `contract`. */
const settleParams = (decisionId: string, destination: string, contract = CONTRACT, fn = "settle") => [
  { type: "Address", value: b64(Address.fromString(contract).toScVal()) },
  { type: "Sym", value: b64(xdr.ScVal.scvSymbol(fn)) },
  { type: "Bytes", value: b64(xdr.ScVal.scvBytes(Buffer.from(decisionId, "hex"))) },
  { type: "Address", value: b64(Address.fromString(destination).toScVal()) },
];

const settleOp = (over: Record<string, unknown> = {}) => ({
  type: "invoke_host_function",
  transaction_successful: true,
  transaction_hash: TX,
  created_at: "2026-12-21T15:36:07Z",
  source_account: PROVIDER,
  parameters: settleParams(DECISION, MERCHANT),
  asset_balance_changes: [
    {
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER,
      type: "transfer",
      from: TREASURY,
      to: MERCHANT,
      amount: "0.5100000",
    },
  ],
  ...over,
});

const page = (records: unknown[], next?: string) => ({
  _embedded: { records },
  _links: next !== undefined ? { next: { href: next } } : {},
});

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function stubFetch(routes: (url: string) => Response) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => routes(String(url))));
}

const TARGET = { decisionId: DECISION, destination: MERCHANT };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("decodeSettleCall", () => {
  it("reads contract, function, decision id and destination from Horizon's parameters", () => {
    expect(decodeSettleCall({ parameters: settleParams(DECISION, MERCHANT) })).toEqual({
      contractId: CONTRACT,
      fn: "settle",
      decisionId: DECISION,
      destination: MERCHANT,
    });
  });

  it("returns null for a call of another shape", () => {
    expect(decodeSettleCall({ parameters: settleParams(DECISION, MERCHANT).slice(0, 3) })).toBeNull();
    expect(decodeSettleCall({})).toBeNull();
    expect(decodeSettleCall({ parameters: [{ value: "!!", type: "x" }, {}, {}, {}] })).toBeNull();
  });
});

describe("findSettlement", () => {
  it("finds the settle() call that names the decision, with the transfer it made", async () => {
    stubFetch((url) => ok(page(url.includes(MERCHANT) ? [{ type: "payment" }, settleOp()] : [])));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("found");
    if (scan.status !== "found") return;
    expect(scan.matches).toHaveLength(1);
    expect(scan.matches[0]).toEqual({
      hash: TX,
      createdAt: "2026-12-21T15:36:07Z",
      sourceAccount: PROVIDER,
      destinationArg: MERCHANT,
      payment: { from: TREASURY, to: MERCHANT, amount: "0.5100000", assetCode: "USDC", assetIssuer: ISSUER },
    });
  });

  it("searches the decision's bound destination first, even when it is not configured", async () => {
    const seen: string[] = [];
    stubFetch((url) => {
      seen.push(url);
      return ok(page([]));
    });

    const scan = await findSettlement({ decisionId: DECISION, destination: PROVIDER });
    expect(scan.status).toBe("not-found");
    if (scan.status !== "not-found") return;
    expect(scan.scanned).toEqual([PROVIDER, TREASURY, MERCHANT]);
    expect(seen.every((u) => u.includes("/operations") && u.includes("include_failed=false"))).toBe(true);
  });

  it("counts one settlement once even though it appears in BOTH scanned accounts", async () => {
    // A settlement moves money from the treasury to the merchant, so it is genuinely in
    // both histories. Reporting it twice would look exactly like a double-settle.
    stubFetch(() => ok(page([settleOp()])));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("found");
    if (scan.status !== "found") return;
    expect(scan.matches).toHaveLength(1);
    expect(scan.scanned).toEqual([MERCHANT, TREASURY]);
  });

  it("reports two matches rather than picking a winner", async () => {
    const other = TX.replace("aaaa1111", "9999cccc");
    stubFetch(() => ok(page([settleOp(), settleOp({ transaction_hash: other })])));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("found");
    if (scan.status !== "found") return;
    expect(scan.matches.map((m) => m.hash).sort()).toEqual([other, TX].sort());
  });

  it("ignores another decision, another contract, another function and other operations", async () => {
    stubFetch(() =>
      ok(
        page([
          settleOp({ parameters: settleParams(OTHER_DECISION, MERCHANT) }),
          settleOp({ parameters: settleParams(DECISION, MERCHANT, OTHER_CONTRACT) }),
          settleOp({ parameters: settleParams(DECISION, MERCHANT, CONTRACT, "resolve") }),
          { type: "payment", transaction_successful: true, transaction_hash: TX },
        ]),
      ),
    );

    expect((await findSettlement(TARGET)).status).toBe("not-found");
  });

  it("ignores a FAILED settle() even when it names the decision", async () => {
    // A refused call (DestinationMismatch, AlreadySettled) moved no money. Linking it
    // would present a refusal as a receipt.
    stubFetch(() => ok(page([settleOp({ transaction_successful: false })])));

    expect((await findSettlement(TARGET)).status).toBe("not-found");
  });

  it("keeps a match whose transfer list is not exactly one transfer, without a payment", async () => {
    stubFetch(() => ok(page([settleOp({ asset_balance_changes: [] })])));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("found");
    if (scan.status !== "found") return;
    expect(scan.matches[0]!.payment).toBeNull();
  });

  it("treats an account with no history as empty, not as an outage", async () => {
    stubFetch(() => new Response("", { status: 404 }));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("not-found");
    if (scan.status !== "not-found") return;
    expect(scan.exhaustive).toBe(true);
  });

  it("says the search was NOT exhaustive when it stops at the page cap", async () => {
    const full = Array.from({ length: 200 }, () => ({ type: "payment" }));
    stubFetch((url) => ok(page(full, `${url}&cursor=next`)));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("not-found");
    if (scan.status !== "not-found") return;
    expect(scan.exhaustive).toBe(false);
  });

  it("reports a Horizon failure as unavailable, never as not-found", async () => {
    // "not-found" beside settled=true reads as a discrepancy, and an unreachable Horizon
    // must not manufacture one.
    stubFetch(() => new Response("upstream", { status: 503 }));

    const scan = await findSettlement(TARGET);
    expect(scan.status).toBe("unavailable");
    if (scan.status !== "unavailable") return;
    expect(scan.message).toMatch(/503/);
  });
});
