import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { Keypair } from "@aegis/bindings";
import { loadConfig } from "../src/config.js";
import { DEFAULT_PILOT_POLICY, EnrollmentBook, enrollAgent, enrollMessage, type EnrollDeps } from "../src/enroll.js";
import { ParticipantKeyBook } from "../src/participantKeys.js";
import { Registry } from "../src/registry.js";
import { registerRoutes, type Services } from "../src/server.js";
import { decideAccess, registerWriteAuth } from "../src/writeAuth.js";

const ADMIN = "a".repeat(40);
const CONTRACT = "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO";
const SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const tmp = () => mkdtempSync(join(tmpdir(), "aegis-pk-"));

describe("ParticipantKeyBook", () => {
  it("returns the key once and stores only its digest, in a file only the owner can read", () => {
    const path = join(tmp(), "keys.json");
    const book = new ParticipantKeyBook(path);
    const { row, apiKey } = book.issue("Alice at Acme", 3, new Date("2026-12-22T00:00:00Z"));
    expect(apiKey).toMatch(/^aegis_pk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(apiKey.startsWith(`aegis_pk_${row.key_id}_`)).toBe(true);
    const disk = readFileSync(path, "utf8");
    expect(disk).not.toContain(apiKey.split("_").pop()!);
    expect(JSON.parse(disk).schema).toBe("aegis.participant-keys.v1");
    expect(statSync(path).mode & 0o077).toBe(0);
    // survives a restart
    expect(new ParticipantKeyBook(path).match(apiKey)?.key_id).toBe(row.key_id);
  });

  it("matches only the exact key", () => {
    const book = new ParticipantKeyBook(undefined);
    const { apiKey } = book.issue("p", 3);
    const last = apiKey.at(-1) === "A" ? "B" : "A";
    expect(book.match(apiKey)).toBeDefined();
    expect(book.match(apiKey.slice(0, -1) + last)).toBeUndefined();
    expect(book.match(ADMIN)).toBeUndefined();
    expect(book.match("aegis_pk_00000000_" + "x".repeat(43))).toBeUndefined();
  });

  it("revokes once and keeps the first time", () => {
    const book = new ParticipantKeyBook(undefined);
    const { row } = book.issue("p", 3);
    expect(book.revoke(row.key_id, new Date("2026-12-22T01:00:00Z"))?.revoked_at).toBe("2026-12-22T01:00:00.000Z");
    expect(book.revoke(row.key_id, new Date("2026-12-23T01:00:00Z"))?.revoked_at).toBe("2026-12-22T01:00:00.000Z");
    expect(book.revoke("ffffffff")).toBeUndefined();
  });
});

describe("decideAccess", () => {
  const book = new ParticipantKeyBook(undefined);
  const { apiKey: live } = book.issue("live", 3);
  const { apiKey: dead, row: deadRow } = book.issue("dead", 3);
  book.revoke(deadRow.key_id);
  const as = (key: string) => `Bearer ${key}`;

  it("lets a participant enroll and submit intents", () => {
    for (const url of ["/v1/agents/enroll", "/v1/intents/prepare", "/v1/intents/submit", "/v1/intents"]) {
      const d = decideAccess("POST", url, as(live), ADMIN, book);
      expect(d.outcome, url).toBe("allowed");
      expect(d.outcome === "allowed" && d.caller.kind).toBe("participant");
    }
  });

  it("keeps resolve, admin routes and future writes for the operator", () => {
    for (const [m, url] of [
      ["POST", "/v1/decisions/abc/resolve"],
      ["POST", "/v1/admin/keys"],
      ["GET", "/v1/admin/keys"],
      ["PUT", "/v1/something-added-later"],
    ] as const) {
      expect(decideAccess(m, url, as(live), ADMIN, book).outcome, url).toBe("forbidden");
      expect(decideAccess(m, url, as(ADMIN), ADMIN, book).outcome, url).toBe("allowed");
    }
  });

  it("guards admin READS too, which the Phase 1 rule left public", () => {
    expect(decideAccess("GET", "/v1/admin/keys", undefined, ADMIN, book).outcome).toBe("unauthorized");
    expect(decideAccess("GET", "/v1/admin/keys?x=1", undefined, ADMIN, book).outcome).toBe("unauthorized");
    expect(decideAccess("GET", "/v1/agents", undefined, ADMIN, book).outcome).toBe("not-a-write");
  });

  it("refuses a revoked key and says so", () => {
    expect(decideAccess("POST", "/v1/intents/prepare", as(dead), ADMIN, book)).toEqual({
      outcome: "unauthorized",
      revoked: true,
    });
  });

  it("still fails closed with no operator key, participant keys or not", () => {
    expect(decideAccess("POST", "/v1/intents/prepare", as(live), undefined, book).outcome).toBe("writes-disabled");
  });

  it("cannot be slipped onto a participant path with a query string", () => {
    expect(decideAccess("POST", "/v1/intents/prepare?x=1", as(live), ADMIN, book).outcome).toBe("allowed");
    expect(decideAccess("POST", "/v1/decisions/a/resolve?u=/v1/intents", as(live), ADMIN, book).outcome).toBe(
      "forbidden",
    );
  });
});

describe("enrollAgent with a participant key", () => {
  const registry = () => {
    const rows = new Map<string, { agentId: string; address: string; alias: undefined; active: boolean }>();
    return {
      agent: (id: string) => rows.get(id),
      get agentList() {
        return [...rows.values()];
      },
      addAgent(row: { agentId: string; address: string; alias: undefined; active: boolean }) {
        rows.set(row.agentId, row);
        return "added" as const;
      },
    };
  };
  const deps = (over: Partial<EnrollDeps>): EnrollDeps => ({
    contractId: CONTRACT,
    policyAssetSac: SAC,
    pilot: DEFAULT_PILOT_POLICY,
    chain: {
      getPolicy: async () => {
        throw new Error("none");
      },
      registerAgent: async () => ({ version: 1, txHash: "ab".repeat(32) }),
    },
    registry: registry(),
    book: new EnrollmentBook(undefined),
    ...over,
  });
  const enroll = (d: EnrollDeps, id: string, kp = Keypair.random()) =>
    enrollAgent(
      {
        agent_id: id,
        address: kp.publicKey(),
        signature: kp.sign(Buffer.from(enrollMessage(CONTRACT, id, kp.publicKey()))).toString("base64"),
      },
      d,
    );

  it("records the owner and caps agents per key", async () => {
    const shared = deps({});
    const p1 = { ...shared, participant: { keyId: "11111111", maxAgents: 2 } };
    expect((await enroll(p1, "p1-a")).status).toBe(201);
    expect((await enroll(p1, "p1-b")).status).toBe(201);
    const third = await enroll(p1, "p1-c");
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ error: "participant_full" });
    expect(shared.book.ownerOf("p1-a")).toBe("11111111");
    // another participant is not affected by p1's cap
    expect((await enroll({ ...shared, participant: { keyId: "22222222", maxAgents: 2 } }, "p2-a")).status).toBe(201);
  });

  it("does not hand one participant's agent to another", async () => {
    const shared = deps({});
    const kp = Keypair.random();
    expect((await enroll({ ...shared, participant: { keyId: "11111111", maxAgents: 3 } }, "mine", kp)).status).toBe(201);
    const other = await enroll({ ...shared, participant: { keyId: "22222222", maxAgents: 3 } }, "mine", kp);
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ error: "agent_id_taken" });
    // the owner and the operator get the idempotent answer
    expect((await enroll({ ...shared, participant: { keyId: "11111111", maxAgents: 3 } }, "mine", kp)).status).toBe(200);
    expect((await enroll(shared, "mine", kp)).status).toBe(200);
  });
});

describe("gateway routes with participant keys", () => {
  const config = loadConfig({
    STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
    STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    CONTRACT_ID: CONTRACT,
    OPERATOR_SECRET: Keypair.random().secret(),
    AEGIS_WRITE_KEY: ADMIN,
    ENROLLED_AGENTS_PATH: "",
    PARTICIPANT_KEYS_PATH: "",
  } as NodeJS.ProcessEnv);

  async function server() {
    const participants = new ParticipantKeyBook(undefined);
    const book = new EnrollmentBook(undefined);
    const registry = Registry.load(
      resolve(import.meta.dirname, "../registry.json"),
      resolve(import.meta.dirname, "../../../services.json"),
      CONTRACT,
    );
    const app = Fastify();
    registerWriteAuth(app, config.writeKey, participants);
    // The chain and store are never reached on the paths under test: the guard and the
    // ownership check answer first. A call into either would throw and fail the test.
    registerRoutes(app, {
      config,
      registry,
      chain: {} as Services["chain"],
      store: {} as Services["store"],
      enrollment: { book, pilot: DEFAULT_PILOT_POLICY },
      participants,
    });
    await app.ready();
    return { app, participants, book, registry };
  }

  it("issues, lists and revokes through the admin API, and never lists the key", async () => {
    const { app } = await server();
    const admin = { authorization: `Bearer ${ADMIN}` };
    const issued = await app.inject({ method: "POST", url: "/v1/admin/keys", headers: admin, payload: { label: "Bob" } });
    expect(issued.statusCode).toBe(201);
    const { key_id, api_key, max_agents } = issued.json();
    expect(max_agents).toBe(3);

    const listed = await app.inject({ method: "GET", url: "/v1/admin/keys", headers: admin });
    expect(listed.json().keys).toHaveLength(1);
    expect(listed.body).not.toContain(api_key);
    expect(listed.body).not.toContain("key_sha256");

    const asParticipant = { authorization: `Bearer ${api_key}` };
    expect((await app.inject({ method: "GET", url: "/v1/admin/keys", headers: asParticipant })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/v1/admin/keys" })).statusCode).toBe(401);

    const revoked = await app.inject({ method: "POST", url: `/v1/admin/keys/${key_id}/revoke`, headers: admin });
    expect(revoked.json().revoked_at).not.toBeNull();
    const after = await app.inject({
      method: "POST",
      url: "/v1/intents/prepare",
      headers: asParticipant,
      payload: {},
    });
    expect(after.statusCode).toBe(401);
    expect(after.json().error).toBe("key_revoked");
  });

  it("refuses intents for an agent the key did not enroll, before touching the chain", async () => {
    const { app, participants, book, registry } = await server();
    const { apiKey, row } = participants.issue("Carol", 3);
    const other = participants.issue("Dan", 3);
    const kp = Keypair.random();
    registry.addAgent({ agentId: "carol-1", address: kp.publicKey(), alias: undefined, active: true });
    book.add({ agent_id: "carol-1", address: kp.publicKey(), enrolled_at: new Date().toISOString(), register_tx: null, participant: row.key_id });

    const intent = (agent_id: string) => ({
      agent_id,
      service_id: "aegis-data-api",
      asset: "USDC",
      amount: "0.05",
      purpose: "test",
      client_ref: "t-1",
    });
    for (const [key, agent] of [
      [other.apiKey, "carol-1"], // someone else's pilot agent
      [apiKey, "agent-1"], // the team's own agent from registry.json
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/intents/prepare",
        headers: { authorization: `Bearer ${key}` },
        payload: intent(agent),
      });
      expect(res.statusCode, `${agent}`).toBe(403);
      expect(res.json().error).toBe("agent_not_yours");
    }

    const table = await app.inject({ method: "GET", url: "/v1/agents" });
    const carol = table.json().agents.find((a: { agent_id: string }) => a.agent_id === "carol-1");
    expect(carol.participant).toBe(row.key_id);
    expect(table.body).not.toContain("Carol");
  });
});
