import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@aegis/bindings";
import type { ChainPolicy } from "../src/chain.js";
import {
  DEFAULT_PILOT_POLICY,
  EnrollmentBook,
  enrollAgent,
  enrollMessage,
  pilotPolicyFor,
  type EnrollDeps,
} from "../src/enroll.js";
import type { AgentRow } from "../src/registry.js";

const CONTRACT = "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO";
const SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

function sign(kp: Keypair, agentId: string, contract = CONTRACT): string {
  return kp.sign(Buffer.from(enrollMessage(contract, agentId, kp.publicKey()))).toString("base64");
}

class FakeRegistry {
  rows = new Map<string, AgentRow>();
  agent(id: string) {
    return this.rows.get(id);
  }
  get agentList() {
    return [...this.rows.values()];
  }
  addAgent(row: AgentRow): "added" | "present" {
    if (this.rows.has(row.agentId)) return "present";
    this.rows.set(row.agentId, row);
    return "added";
  }
}

function setup(over: Partial<EnrollDeps> = {}) {
  const policies = new Map<string, ChainPolicy>();
  const registered: ChainPolicy[] = [];
  const registry = new FakeRegistry();
  const deps: EnrollDeps = {
    contractId: CONTRACT,
    policyAssetSac: SAC,
    pilot: DEFAULT_PILOT_POLICY,
    registry,
    book: new EnrollmentBook(undefined),
    chain: {
      async getPolicy(a) {
        const p = policies.get(a);
        if (!p) throw new Error("AgentNotRegistered");
        return p;
      },
      async registerAgent(p) {
        registered.push(p);
        policies.set(p.agent, p);
        return { version: 1, txHash: "ab".repeat(32) };
      },
    },
    ...over,
  };
  return { deps, policies, registered, registry };
}

describe("enrollAgent", () => {
  it("registers the pilot policy, never one the client chose, and binds the id", async () => {
    const { deps, registered, registry } = setup();
    const kp = Keypair.random();
    const r = await enrollAgent({ agent_id: "acme-bot", address: kp.publicKey(), signature: sign(kp, "acme-bot") }, deps);
    expect(r.status).toBe(201);
    expect(registered).toEqual([pilotPolicyFor(kp.publicKey(), deps)]);
    expect(registered[0]!.allowedServices).toEqual(["aegis-data-api"]);
    expect(registry.agent("acme-bot")?.address).toBe(kp.publicKey());
    expect(deps.book.list).toHaveLength(1);
  });

  it("refuses a signature by another key, or for another contract", async () => {
    const { deps, registered } = setup();
    const kp = Keypair.random();
    const other = Keypair.random();
    const forged = other.sign(Buffer.from(enrollMessage(CONTRACT, "x-bot", kp.publicKey()))).toString("base64");
    expect((await enrollAgent({ agent_id: "x-bot", address: kp.publicKey(), signature: forged }, deps)).status).toBe(403);
    const elsewhere = sign(kp, "x-bot", "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect((await enrollAgent({ agent_id: "x-bot", address: kp.publicKey(), signature: elsewhere }, deps)).status).toBe(403);
    expect(registered).toHaveLength(0);
  });

  it("rejects malformed ids and addresses before touching the chain", async () => {
    const { deps, registered } = setup();
    const kp = Keypair.random();
    for (const id of ["A-bot", "ab", "-bot", "bot_1", "x".repeat(49)]) {
      expect((await enrollAgent({ agent_id: id, address: kp.publicKey(), signature: sign(kp, id) }, deps)).status).toBe(400);
    }
    expect((await enrollAgent({ agent_id: "ok-bot", address: CONTRACT, signature: "AA==" }, deps)).status).toBe(400);
    expect(registered).toHaveLength(0);
  });

  it("will not move an agent_id to a new key, or give one key two ids", async () => {
    const { deps } = setup();
    const a = Keypair.random();
    const b = Keypair.random();
    await enrollAgent({ agent_id: "first", address: a.publicKey(), signature: sign(a, "first") }, deps);
    const steal = await enrollAgent({ agent_id: "first", address: b.publicKey(), signature: sign(b, "first") }, deps);
    expect(steal).toMatchObject({ status: 409, body: { error: "agent_id_taken" } });
    const second = await enrollAgent({ agent_id: "second", address: a.publicKey(), signature: sign(a, "second") }, deps);
    expect(second).toMatchObject({ status: 409, body: { error: "address_taken" } });
    const again = await enrollAgent({ agent_id: "first", address: a.publicKey(), signature: sign(a, "first") }, deps);
    expect(again.status).toBe(200);
  });

  it("re-adopts a lost binding only when the on-chain policy is the pilot policy", async () => {
    const { deps, policies, registered } = setup();
    const lost = Keypair.random();
    policies.set(lost.publicKey(), pilotPolicyFor(lost.publicKey(), deps));
    const r = await enrollAgent({ agent_id: "lost-bot", address: lost.publicKey(), signature: sign(lost, "lost-bot") }, deps);
    expect(r).toMatchObject({ status: 201, body: { outcome: "readopted" } });

    const owners = Keypair.random();
    policies.set(owners.publicKey(), { ...pilotPolicyFor(owners.publicKey(), deps), perIntentCap: 5_000_000_000n });
    const r2 = await enrollAgent({ agent_id: "owners", address: owners.publicKey(), signature: sign(owners, "owners") }, deps);
    expect(r2).toMatchObject({ status: 409, body: { error: "address_registered" } });
    expect(registered).toHaveLength(0);
  });

  it("stops at the pilot cap", async () => {
    const { deps } = setup({ pilot: { ...DEFAULT_PILOT_POLICY, maxAgents: 1 } });
    const a = Keypair.random();
    const b = Keypair.random();
    expect((await enrollAgent({ agent_id: "one", address: a.publicKey(), signature: sign(a, "one") }, deps)).status).toBe(201);
    expect((await enrollAgent({ agent_id: "two", address: b.publicKey(), signature: sign(b, "two") }, deps)).status).toBe(429);
  });

  it("counts decisions for enrolled agents only, keeping the first time", async () => {
    const { deps } = setup();
    const kp = Keypair.random();
    await enrollAgent({ agent_id: "pilot-1", address: kp.publicKey(), signature: sign(kp, "pilot-1") }, deps);
    deps.book.noteDecision("pilot-1", new Date("2026-12-21T10:00:00Z"));
    deps.book.noteDecision("pilot-1", new Date("2026-12-21T11:00:00Z"));
    deps.book.noteDecision("agent-1", new Date("2026-12-21T11:00:00Z"));
    expect(deps.book.list).toMatchObject([
      { agent_id: "pilot-1", decisions: 2, first_decision_at: "2026-12-21T10:00:00.000Z" },
    ]);
  });

  it("persists the binding so a restart keeps it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "enroll-")), "agents.json");
    const { deps } = setup({ book: new EnrollmentBook(path) });
    const kp = Keypair.random();
    await enrollAgent({ agent_id: "kept", address: kp.publicKey(), signature: sign(kp, "kept") }, deps);
    expect(new EnrollmentBook(path).list).toMatchObject([{ agent_id: "kept", address: kp.publicKey() }]);
    expect(JSON.parse(readFileSync(path, "utf8")).schema).toBe("aegis.enrolled-agents.v1");
  });
});
