/**
 * Per-participant API keys for the Phase 2 pilot (SOW 2, D3).
 *
 * WHY NOT ONE SHARED KEY
 *
 * With a single AEGIS_WRITE_KEY handed to every pilot participant, one leak means
 * rotating it for everybody, nobody can be cut off alone, any participant can submit
 * intents for any other participant's agent id, and the gateway cannot tell two
 * integrations apart. A participant key fixes all four: it is revocable on its own,
 * it owns the agents it enrolled and only those, it caps how many agents one
 * participant can enroll (each enrolled agent can spend from the treasury), and the
 * key id is the participant's public, anonymous identity in the pilot metrics.
 *
 * WHAT IS STORED
 *
 * Only a SHA-256 of each key. The key itself is shown once, to the operator who
 * issues it, and is never written to disk or logged by the gateway. A key is
 * `aegis_pk_<key_id>_<secret>`: the key id selects the row, the digest of the whole
 * key is compared in constant time.
 *
 * WHAT A PARTICIPANT KEY MAY DO
 *
 * Enroll agents and submit intents for agents it enrolled. Nothing else: resolve
 * (which this process signs as the OWNER) and the /v1/admin routes stay behind
 * AEGIS_WRITE_KEY, the operator's key. See ./writeAuth.ts.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const KEY_PREFIX = "aegis_pk_";
const KEY_RE = /^aegis_pk_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;
export const KEY_ID_RE = /^[0-9a-f]{8}$/;

export const DEFAULT_PARTICIPANT_MAX_AGENTS = 3;

export interface ParticipantKey {
  key_id: string;
  /** Who it was issued to. Operator-side only: never served on a public route. */
  label: string;
  key_sha256: string;
  created_at: string;
  revoked_at: string | null;
  max_agents: number;
}

const digest = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest();

export class ParticipantKeyBook {
  private rows: ParticipantKey[] = [];

  constructor(private readonly path: string | undefined) {
    if (path && existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { keys?: ParticipantKey[] };
      this.rows = Array.isArray(parsed.keys) ? parsed.keys : [];
    }
  }

  get list(): readonly ParticipantKey[] {
    return this.rows;
  }

  get(keyId: string): ParticipantKey | undefined {
    return this.rows.find((r) => r.key_id === keyId);
  }

  /** Returns the key exactly once. The book keeps only its digest. */
  issue(label: string, maxAgents: number, now: Date = new Date()): { row: ParticipantKey; apiKey: string } {
    let keyId: string;
    do keyId = randomBytes(4).toString("hex");
    while (this.get(keyId));
    const apiKey = `${KEY_PREFIX}${keyId}_${randomBytes(32).toString("base64url")}`;
    const row: ParticipantKey = {
      key_id: keyId,
      label,
      key_sha256: digest(apiKey).toString("hex"),
      created_at: now.toISOString(),
      revoked_at: null,
      max_agents: maxAgents,
    };
    this.rows = [...this.rows, row];
    this.save();
    return { row, apiKey };
  }

  /** Idempotent: revoking a revoked key keeps the first revocation time. */
  revoke(keyId: string, now: Date = new Date()): ParticipantKey | undefined {
    const row = this.get(keyId);
    if (!row) return undefined;
    row.revoked_at ??= now.toISOString();
    this.save();
    return row;
  }

  /**
   * The row a presented key belongs to, revoked or not (the caller tells the two
   * apart), or undefined when it is not one of ours.
   */
  match(presented: string): ParticipantKey | undefined {
    const m = KEY_RE.exec(presented);
    if (!m) return undefined;
    const row = this.get(m[1]!);
    if (!row) return undefined;
    const want = Buffer.from(row.key_sha256, "hex");
    return want.length === 32 && timingSafeEqual(digest(presented), want) ? row : undefined;
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ schema: "aegis.participant-keys.v1", keys: this.rows }, null, 2) + "\n", {
      mode: 0o600,
    });
    renameSync(tmp, this.path);
  }
}
