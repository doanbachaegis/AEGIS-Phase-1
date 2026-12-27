/**
 * Phase 2 pilot enrollment (SOW 2, D3): an outside developer brings their own
 * agent key and gets an agent_id the gateway will accept intents for.
 *
 * WHAT THE CLIENT PROVES, WHAT IT CHOOSES
 *
 * The client proves it holds the key for `address` by signing
 * `AEGIS-ENROLL-v1:{contract}:{agent_id}:{address}` with it. The contract name is
 * in the message so a signature for one deployment cannot enroll the same key on
 * another. The client chooses only its agent_id. The POLICY is the gateway's: a
 * fixed pilot policy with small caps, whitelisting only the pilot services. The
 * owner key signs register_agent(), so letting a caller pick the caps would let
 * anyone with the pilot write key spend the treasury.
 *
 * WHY A FILE AND NOT ONLY MEMORY
 *
 * agent_id -> address is the translation a reviewer needs to recompute an
 * intent_hash (packages/canonical/SPEC.md 5). It has to outlive a restart and be
 * public: GET /v1/agents serves it. When the file is lost (an ephemeral disk),
 * an agent re-enrolls with the same id and key and gets the same binding back,
 * because an on-chain policy equal to the pilot policy is accepted as its own.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Keypair, StrKey } from "@aegis/bindings";
import type { ChainPolicy } from "./chain.js";
import type { AgentRow } from "./registry.js";

export const ENROLL_PREFIX = "AEGIS-ENROLL-v1";

/** Lowercase, digits and dashes; 3 to 48 characters; starts with a letter or digit. */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;

export function enrollMessage(contractId: string, agentId: string, address: string): string {
  return `${ENROLL_PREFIX}:${contractId}:${agentId}:${address}`;
}

export function verifyEnrollSignature(
  contractId: string,
  agentId: string,
  address: string,
  signatureB64: string,
): boolean {
  if (!StrKey.isValidEd25519PublicKey(address)) return false;
  const sig = Buffer.from(signatureB64, "base64");
  if (sig.length !== 64) return false;
  try {
    return Keypair.fromPublicKey(address).verify(
      Buffer.from(enrollMessage(contractId, agentId, address), "utf8"),
      sig,
    );
  } catch {
    return false;
  }
}

export interface PilotPolicy {
  allowedServices: string[];
  perIntentCap: bigint;
  cumulativeWindowCap: bigint;
  windowSeconds: bigint;
  approvalThreshold: bigint;
  /** Most agents this gateway will enroll; bounds what the treasury can lose. */
  maxAgents: number;
}

/** 7-decimal USDC: 1 per intent, 5 a day, approval above 0.5. */
export const DEFAULT_PILOT_POLICY: PilotPolicy = {
  allowedServices: ["aegis-data-api"],
  perIntentCap: 10_000_000n,
  cumulativeWindowCap: 50_000_000n,
  windowSeconds: 86_400n,
  approvalThreshold: 5_000_000n,
  maxAgents: 25,
};

export interface EnrolledAgent {
  agent_id: string;
  address: string;
  enrolled_at: string;
  register_tx: string | null;
  /** Key id of the participant key that enrolled it (./participantKeys.ts); absent for the operator. */
  participant?: string | undefined;
  /** Pilot metrics: when this agent's first on-chain decision landed, and how many. */
  first_decision_at?: string | undefined;
  decisions?: number | undefined;
}

/** The enrolled-agent file. Written whole and renamed into place. */
export class EnrollmentBook {
  private rows: EnrolledAgent[] = [];

  constructor(private readonly path: string | undefined) {
    if (path && existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { agents?: EnrolledAgent[] };
      this.rows = Array.isArray(parsed.agents) ? parsed.agents : [];
    }
  }

  get list(): readonly EnrolledAgent[] {
    return this.rows;
  }

  add(row: EnrolledAgent): void {
    this.rows = [...this.rows.filter((r) => r.agent_id !== row.agent_id), row];
    this.save();
  }

  /** The participant key that owns an enrolled agent, if any. */
  ownerOf(agentId: string): string | undefined {
    return this.rows.find((r) => r.agent_id === agentId)?.participant;
  }

  /** Count a decision for an enrolled agent. Agents from registry.json are not pilot users. */
  noteDecision(agentId: string, at: Date): void {
    const row = this.rows.find((r) => r.agent_id === agentId);
    if (!row) return;
    row.decisions = (row.decisions ?? 0) + 1;
    row.first_decision_at ??= at.toISOString();
    this.save();
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ schema: "aegis.enrolled-agents.v1", agents: this.rows }, null, 2) + "\n");
    renameSync(tmp, this.path);
  }
}

export interface EnrollChain {
  /** Throws when the agent has no policy; the caller maps that to "not registered". */
  getPolicy(address: string): Promise<ChainPolicy>;
  registerAgent(policy: ChainPolicy): Promise<{ version: number; txHash: string | undefined }>;
}

export interface EnrollRegistry {
  agent(agentId: string): AgentRow | undefined;
  readonly agentList: AgentRow[];
  addAgent(row: AgentRow): "added" | "present";
}

export interface EnrollDeps {
  contractId: string;
  /** SAC address of the policy asset. */
  policyAssetSac: string;
  pilot: PilotPolicy;
  chain: EnrollChain;
  registry: EnrollRegistry;
  book: EnrollmentBook;
  /** The participant key making the call; absent when the operator enrolls. */
  participant?: { keyId: string; maxAgents: number } | undefined;
  now?: () => Date;
}

export interface EnrollRequest {
  agent_id: string;
  address: string;
  signature: string;
}

export type EnrollResult =
  | { status: 201 | 200; body: Record<string, unknown> }
  | { status: 400 | 403 | 409 | 429; body: { error: string; detail: string } };

function samePilotPolicy(p: ChainPolicy, pilot: PilotPolicy, sac: string): boolean {
  return (
    p.allowedAsset === sac &&
    p.perIntentCap === pilot.perIntentCap &&
    p.cumulativeWindowCap === pilot.cumulativeWindowCap &&
    p.windowSeconds === pilot.windowSeconds &&
    p.approvalThreshold === pilot.approvalThreshold &&
    p.allowedServices.length === pilot.allowedServices.length &&
    p.allowedServices.every((s, i) => s === pilot.allowedServices[i])
  );
}

export function pilotPolicyFor(address: string, deps: Pick<EnrollDeps, "pilot" | "policyAssetSac">): ChainPolicy {
  return {
    agent: address,
    allowedAsset: deps.policyAssetSac,
    allowedServices: [...deps.pilot.allowedServices],
    approvalThreshold: deps.pilot.approvalThreshold,
    cumulativeWindowCap: deps.pilot.cumulativeWindowCap,
    perIntentCap: deps.pilot.perIntentCap,
    windowSeconds: deps.pilot.windowSeconds,
    status: 0,
    version: 1,
  };
}

/**
 * Callers must serialize this (one enrollment at a time): the cap check and the
 * duplicate checks read state that the same call then changes.
 */
export async function enrollAgent(req: EnrollRequest, deps: EnrollDeps): Promise<EnrollResult> {
  const bad = (status: 400 | 403 | 409 | 429, error: string, detail: string): EnrollResult => ({
    status,
    body: { error, detail },
  });
  if (!AGENT_ID_RE.test(req.agent_id)) {
    return bad(400, "invalid_agent_id", "agent_id must be 3 to 48 of [a-z0-9-], starting with a letter or digit");
  }
  if (!StrKey.isValidEd25519PublicKey(req.address)) {
    return bad(400, "invalid_address", "address must be a Stellar G... account");
  }
  if (!verifyEnrollSignature(deps.contractId, req.agent_id, req.address, req.signature)) {
    return bad(
      403,
      "bad_signature",
      `signature must be the address key's ed25519 signature over "${enrollMessage(deps.contractId, req.agent_id, req.address)}", base64`,
    );
  }

  const existing = deps.registry.agent(req.agent_id);
  if (existing && existing.address !== req.address) {
    return bad(409, "agent_id_taken", `agent_id "${req.agent_id}" is bound to another address`);
  }
  const other = deps.registry.agentList.find((a) => a.address === req.address && a.agentId !== req.agent_id);
  if (other) {
    return bad(409, "address_taken", `address is already enrolled as "${other.agentId}"`);
  }
  if (existing) {
    const owner = deps.book.list.find((r) => r.agent_id === req.agent_id)?.participant;
    if (deps.participant && owner !== deps.participant.keyId) {
      // The same key can enroll under two API keys only if both participants hold it;
      // the agent stays with whoever enrolled it first.
      return bad(409, "agent_id_taken", `agent_id "${req.agent_id}" belongs to another participant`);
    }
    return { status: 200, body: enrolledBody(req, deps, null, "already_enrolled") };
  }
  if (deps.book.list.length >= deps.pilot.maxAgents) {
    return bad(429, "pilot_full", `this gateway enrolls at most ${deps.pilot.maxAgents} pilot agents`);
  }
  if (deps.participant) {
    const mine = deps.book.list.filter((r) => r.participant === deps.participant!.keyId).length;
    if (mine >= deps.participant.maxAgents) {
      return bad(
        429,
        "participant_full",
        `this API key may enroll at most ${deps.participant.maxAgents} agents; ask the AEGIS team for more`,
      );
    }
  }

  let onChain: ChainPolicy | undefined;
  try {
    onChain = await deps.chain.getPolicy(req.address);
  } catch {
    onChain = undefined; // not registered; any other chain fault surfaces at register time
  }
  let txHash: string | null = null;
  if (onChain) {
    // The binding file was lost, or the key belongs to an agent the owner set up
    // by hand. Only the first is ours to re-adopt.
    if (!samePilotPolicy(onChain, deps.pilot, deps.policyAssetSac)) {
      return bad(409, "address_registered", "this address already has a non-pilot policy on chain");
    }
  } else {
    const r = await deps.chain.registerAgent(pilotPolicyFor(req.address, deps));
    txHash = r.txHash ?? null;
  }

  deps.registry.addAgent({ agentId: req.agent_id, address: req.address, alias: undefined, active: true });
  deps.book.add({
    agent_id: req.agent_id,
    address: req.address,
    enrolled_at: (deps.now?.() ?? new Date()).toISOString(),
    register_tx: txHash,
    ...(deps.participant ? { participant: deps.participant.keyId } : {}),
  });
  return { status: 201, body: enrolledBody(req, deps, txHash, onChain ? "readopted" : "registered") };
}

function enrolledBody(
  req: EnrollRequest,
  deps: EnrollDeps,
  txHash: string | null,
  outcome: string,
): Record<string, unknown> {
  return {
    outcome,
    agent_id: req.agent_id,
    address: req.address,
    contract_id: deps.contractId,
    register_tx: txHash,
    policy: {
      allowed_services: deps.pilot.allowedServices,
      allowed_asset: deps.policyAssetSac,
      per_intent_cap: deps.pilot.perIntentCap.toString(),
      cumulative_window_cap: deps.pilot.cumulativeWindowCap.toString(),
      window_seconds: deps.pilot.windowSeconds.toString(),
      approval_threshold: deps.pilot.approvalThreshold.toString(),
    },
  };
}
