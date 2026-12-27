import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { fromHex } from "@aegis/canonical";
import type { ChainDecision } from "../src/chain.js";
import {
  checkCallDestination,
  checkSettleCall,
  checkTransfer,
  decodeSettleCall,
  stroopsOf,
  type InvokeOperation,
} from "../src/settlement.js";

const PASS = "Test SDF Network ; September 2015";
const CONTRACT = "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO";
const SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const TREASURY = "GBZZPQQHAAABQEHRYIF7GQ4ZL2ULZVRHJNZDOR5SS3XP23DIPX5JWNY3";
const MERCHANT = "GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY";
const OTHER = "GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH";
const DID = "43846558bca8833c9e58623ea15b5075b70de8adc0725e3b1077c1335f4930f7";

const decision: ChainDecision = {
  decisionId: fromHex(DID),
  intentHash: new Uint8Array(32),
  agent: OTHER,
  serviceId: "openai-api",
  asset: SAC,
  amount: 15_000_000n,
  policyVersion: 1,
  verdict: "Approved",
  reasonCode: "Ok",
  originalReasonCode: "Ok",
  ledgerSeq: 1,
  destination: MERCHANT,
  resolved: false,
  settled: true,
};

const b64 = (v: xdr.ScVal) => v.toXDR("base64");

function op(over: { fn?: string; dest?: string; to?: string; amount?: string; from?: string; code?: string } = {}): InvokeOperation {
  return {
    type: "invoke_host_function",
    parameters: [
      { type: "Address", value: b64(new Address(CONTRACT).toScVal()) },
      { type: "Sym", value: b64(xdr.ScVal.scvSymbol(over.fn ?? "settle")) },
      { type: "Bytes", value: b64(xdr.ScVal.scvBytes(Buffer.from(DID, "hex"))) },
      { type: "Address", value: b64(new Address(over.dest ?? MERCHANT).toScVal()) },
    ],
    asset_balance_changes: [
      {
        asset_type: "credit_alphanum4",
        asset_code: over.code ?? "USDC",
        asset_issuer: ISSUER,
        type: "transfer",
        from: over.from ?? TREASURY,
        to: over.to ?? MERCHANT,
        amount: over.amount ?? "1.5000000",
      },
    ],
  };
}

const statusOf = (checks: { id: string; status: string }[], id: string) => checks.find((c) => c.id === id)?.status;

describe("Phase 2 settlement checks", () => {
  it("decodes settle(decision_id, destination) from Horizon parameters", () => {
    const call = decodeSettleCall(op());
    expect(call).toMatchObject({ contractId: CONTRACT, fn: "settle", destination: MERCHANT });
    expect(checkSettleCall(call, CONTRACT).status).toBe("pass");
  });

  it("fails a call to another function", () => {
    expect(checkSettleCall(decodeSettleCall(op({ fn: "authorize" })), CONTRACT).status).toBe("fail");
  });

  it("fails a call that named another destination", () => {
    const call = decodeSettleCall(op({ dest: OTHER }));
    if ("error" in call) throw new Error(call.error);
    expect(checkCallDestination(call, decision).status).toBe("fail");
  });

  it("passes an honest transfer", () => {
    const checks = checkTransfer(op(), decision, TREASURY, PASS);
    expect(checks.every((c) => c.status === "pass")).toBe(true);
  });

  it.each([
    ["to another account", { to: OTHER }, "payment.destination"],
    ["one stroop short", { amount: "1.4999999" }, "payment.amount"],
    ["from another account", { from: OTHER }, "payment.source"],
    ["in another asset", { code: "EURC" }, "payment.asset"],
  ])("fails a transfer %s", (_l, over, id) => {
    expect(statusOf(checkTransfer(op(over), decision, TREASURY, PASS), id)).toBe("fail");
  });

  it("reads Horizon amounts to the stroop", () => {
    expect(stroopsOf("1.5000000")).toBe(15_000_000n);
    expect(stroopsOf("0.0000001")).toBe(1n);
    expect(stroopsOf("12")).toBe(120_000_000n);
  });
});
