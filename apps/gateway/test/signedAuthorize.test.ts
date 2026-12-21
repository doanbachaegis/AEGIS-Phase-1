import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  Address,
  Keypair,
  StrKey,
  authorizeEntry,
  nativeToScVal,
  xdr,
} from "@aegis/bindings";
import { AegisChain, ChainUnavailableError, SubmissionRejectedError } from "../src/chain.js";
import type { AgentSigner } from "../src/agentSigner.js";

/**
 * The /submit gate, exercised offline: every refusal here happens before the
 * gateway opens a connection, so an unreachable RPC URL is enough.
 */

const PASSPHRASE = "Test SDF Network ; September 2015";
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const caller = Keypair.random();
const agent = Keypair.random();
const HASH = "ab".repeat(32);

const noAgents: AgentSigner = {
  kind: "none",
  canSign: () => false,
  authEntrySignerFor: () => {
    throw new Error("no keys");
  },
};

const chain = new AegisChain({
  rpcUrl: "http://127.0.0.1:9",
  networkPassphrase: PASSPHRASE,
  contractId: CONTRACT,
  caller,
  owner: undefined,
  agentSigner: noAgents,
  txTimeoutSeconds: 5,
});

interface Shape {
  contract?: string;
  fn?: string;
  callerAddr?: string;
  hash?: string;
}

function invocation(shape: Shape = {}): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(shape.contract ?? CONTRACT).toScAddress(),
    functionName: shape.fn ?? "authorize",
    args: [
      new Address(shape.callerAddr ?? caller.publicKey()).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(shape.hash ?? HASH, "hex")),
      new Address(agent.publicKey()).toScVal(),
      nativeToScVal("svc-api", { type: "string" }),
      new Address(CONTRACT).toScVal(),
      nativeToScVal(10_000_000n, { type: "i128" }),
    ],
  });
}

function unsignedEntry(shape: Shape = {}): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(agent.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation(shape)),
      subInvocations: [],
    }),
  });
}

const signed = async (shape: Shape = {}): Promise<string> =>
  (await authorizeEntry(unsignedEntry(shape), agent, 1_000, PASSPHRASE)).toXDR("base64");

async function rejection(entries: string[], hash = HASH): Promise<string> {
  try {
    await chain.submitSignedAuthorize(entries, hash);
  } catch (e) {
    if (e instanceof SubmissionRejectedError) return e.code;
    return `other:${(e as Error).name}`;
  }
  return "accepted";
}

describe("submitSignedAuthorize gate", () => {
  it("lets a correctly signed authorize through to the network", async () => {
    // It passes the gate and then fails on the unreachable RPC, which is the point.
    await expect(chain.submitSignedAuthorize([await signed()], HASH)).rejects.toBeInstanceOf(
      ChainUnavailableError,
    );
  });

  it("refuses an unsigned agent entry", async () => {
    expect(await rejection([unsignedEntry().toXDR("base64")])).toBe("agent_signature_missing");
  });

  it("refuses a call that names a different caller", async () => {
    expect(await rejection([await signed({ callerAddr: Keypair.random().publicKey() })])).toBe("wrong_caller");
  });

  it("refuses a signature over a different intent hash", async () => {
    expect(await rejection([await signed({ hash: "cd".repeat(32) })])).toBe("intent_hash_mismatch");
  });

  it("refuses a signature for another contract", async () => {
    expect(await rejection([await signed({ contract: OTHER_CONTRACT })])).toBe("wrong_contract");
  });

  it("refuses a signature for another function", async () => {
    expect(await rejection([await signed({ fn: "resolve" })])).toBe("wrong_invocation");
  });

  it("refuses bytes that are not an auth entry", async () => {
    expect(await rejection(["bm90IHhkcg=="])).toBe("malformed_auth_entry");
  });

  it("refuses a vector with no address entry at all", async () => {
    const sourceOnly = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: unsignedEntry().rootInvocation(),
    });
    expect(await rejection([sourceOnly.toXDR("base64")])).toBe("agent_signature_missing");
  });
});
