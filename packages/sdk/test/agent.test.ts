import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { AegisAgent, SigningRefusedError, checkEntry } from "../src/index.js";

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const SAC = StrKey.encodeContract(Buffer.alloc(32, 8));
const gatewayCaller = Keypair.random().publicKey();
const agentKp = Keypair.random();

const intent = {
  serviceId: "openai-api",
  asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  amount: "1.5",
  purpose: "embedding batch",
  clientRef: "job-1",
};

const agent = (fetchImpl?: typeof fetch) =>
  new AegisAgent({
    gatewayUrl: "https://gw.example",
    apiKey: "k",
    agentId: "agent-1",
    secretKey: agentKp.secret(),
    contractId: CONTRACT,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });

function entry(over: { hash?: string; amount?: bigint; service?: string; fn?: string; to?: string } = {}) {
  const hash = over.hash ?? agent().intentHash(intent);
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(over.to ?? agentKp.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString("5"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(CONTRACT).toScAddress(),
          functionName: over.fn ?? "authorize",
          args: [
            new Address(gatewayCaller).toScVal(),
            xdr.ScVal.scvBytes(Buffer.from(hash, "hex")),
            new Address(agentKp.publicKey()).toScVal(),
            nativeToScVal(over.service ?? "openai-api", { type: "string" }),
            new Address(SAC).toScVal(),
            nativeToScVal(over.amount ?? 15_000_000n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
}

const want = () => ({
  contractId: CONTRACT,
  agentAddress: agentKp.publicKey(),
  intentHashHex: agent().intentHash(intent),
  serviceId: "openai-api",
  amountStroops: 15_000_000n,
});

describe("checkEntry", () => {
  it("accepts the call the agent asked for", () => {
    expect(() => checkEntry(entry(), want())).not.toThrow();
  });
  it.each([
    ["a larger amount", { amount: 15_000_001n }],
    ["another service", { service: "anthropic-api" }],
    ["another intent hash", { hash: "00".repeat(32) }],
    ["another function", { fn: "resolve" }],
    ["another signer", { to: Keypair.random().publicKey() }],
  ])("refuses %s", (_label, over) => {
    expect(() => checkEntry(entry(over), want())).toThrow(SigningRefusedError);
  });
});

describe("AegisAgent.authorize", () => {
  function gateway(served: xdr.SorobanAuthorizationEntry) {
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ path, body });
      const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
      if (path === "/v1/intents/prepare") {
        return ok({
          status: "needs_signature",
          intent_hash: agent().intentHash(intent),
          auth_entries: [{ xdr: served.toXDR("base64"), address: agentKp.publicKey() }],
          valid_until_ledger: 1000,
        });
      }
      return ok({
        verdict: "Approved",
        reason_code: "Ok",
        decision_id: "aa".repeat(32),
        intent_hash: agent().intentHash(intent),
        destination: "GMERCHANT",
        settled: false,
        tx_hash: "bb".repeat(32),
      });
    }) as typeof fetch;
    return { impl, calls };
  }

  it("signs its own entry and submits it with the intent", async () => {
    const gw = gateway(entry());
    const r = await agent(gw.impl).authorize(intent);
    expect(r.verdict).toBe("Approved");
    const submit = gw.calls.find((c) => c.path === "/v1/intents/submit")!;
    const sent = xdr.SorobanAuthorizationEntry.fromXDR((submit.body.auth_entries as string[])[0]!, "base64");
    expect(sent.credentials().address().signature().switch()).not.toBe(xdr.ScValType.scvVoid());
    expect((submit.body.intent as Record<string, string>).amount).toBe("1.5");
  });

  it("refuses to sign when the gateway prepared a different amount", async () => {
    const gw = gateway(entry({ amount: 999_000_000n }));
    await expect(agent(gw.impl).authorize(intent)).rejects.toBeInstanceOf(SigningRefusedError);
    expect(gw.calls.some((c) => c.path === "/v1/intents/submit")).toBe(false);
  });
});

describe("enroll", () => {
  it("signs the enrollment message with the agent's own key, pinned to the contract", async () => {
    let sent: { url: string; body: Record<string, string> } | undefined;
    const fake = (async (url: string, init?: RequestInit) => {
      sent = { url, body: JSON.parse(String(init?.body)) as Record<string, string> };
      return new Response(JSON.stringify({ outcome: "registered" }), { status: 201 });
    }) as typeof fetch;
    const out = await agent(fake).enroll();
    expect(out.outcome).toBe("registered");
    expect(sent!.url).toBe("https://gw.example/v1/agents/enroll");
    expect(sent!.body).toMatchObject({ agent_id: "agent-1", address: agentKp.publicKey() });
    const msg = Buffer.from(`AEGIS-ENROLL-v1:${CONTRACT}:agent-1:${agentKp.publicKey()}`);
    expect(agentKp.verify(msg, Buffer.from(sent!.body.signature!, "base64"))).toBe(true);
  });

  it("generates a key the agent can be built from", () => {
    const k = AegisAgent.generateKey();
    expect(Keypair.fromSecret(k.secretKey).publicKey()).toBe(k.address);
  });
});
