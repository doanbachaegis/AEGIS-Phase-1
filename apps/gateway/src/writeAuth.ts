/**
 * Who may WRITE through this gateway.
 *
 * README, Phase 1 boundaries: *"The console is publicly readable; intent submission is
 * not."* Reads are public on purpose — §6.3 turns on a stranger being able to check a
 * decision — but the two write paths are not, and until this module existed the deployed
 * gateway accepted both from anyone who knew the URL.
 *
 * WHY THE CONTRACT GATE IS NOT ENOUGH
 *
 * `resolve()` is owner-only on chain via `require_owner`, which stops a leaked OPERATOR
 * key from standing in for the owner. It does not stop an anonymous HTTP caller: this
 * process holds OWNER_SECRET and signs as the owner for whoever reaches the endpoint. The
 * contract gate defends the key hierarchy; this defends the door. They are different
 * threats and the first does not imply the second.
 *
 * SCOPED BY METHOD, NOT BY ROUTE
 *
 * The guard covers every non-read method under the API prefixes rather than a list of
 * paths, so a write route added later is protected by default instead of by memory. That
 * is the same reasoning as the `onRoute` guard in ./staticConsole.ts: make the unsafe
 * thing impossible to reach by forgetting, not merely documented.
 *
 * FAIL CLOSED
 *
 * An unset key DISABLES writes rather than opening them. A misconfigured deploy then
 * refuses to accept intents — loudly, with the variable named in the response — instead
 * of quietly serving the whole internet, which is exactly the failure this module exists
 * to remove. `/health` reports which of the two states the process is in.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API_PREFIXES, isApiPath } from "./staticConsole.js";

/**
 * Anything below this is a password, not a key. Refusing at BOOT rather than at request
 * time means a weak value cannot sit unnoticed in a running deployment.
 */
export const MIN_WRITE_KEY_LENGTH = 24;

/** Methods that only read. OPTIONS is here so a CORS preflight is never challenged. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** True when this request would change state through the API and must present a key. */
export function isGuardedWrite(
  method: string,
  url: string,
  prefixes: readonly string[] = API_PREFIXES,
): boolean {
  if (READ_METHODS.has(method.toUpperCase())) return false;
  // A query string or fragment must not smuggle a path past the prefix test.
  const path = url.split(/[?#]/, 1)[0] ?? url;
  return isApiPath(path, prefixes);
}

/** The presented key, from `Authorization: Bearer <key>`. Null when absent or malformed. */
export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Constant-time comparison.
 *
 * `timingSafeEqual` throws on a length mismatch, and the lengths themselves are a
 * side channel, so both sides are hashed to a fixed width first — comparing digests
 * leaks nothing about the key's length or content.
 */
export function keyMatches(presented: string, expected: string): boolean {
  const digest = (v: string): Buffer => createHash("sha256").update(v, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

export type WriteAuthOutcome = "allowed" | "not-a-write" | "writes-disabled" | "unauthorized";

/**
 * Who is calling. `admin` holds AEGIS_WRITE_KEY (the operator); `participant` holds a
 * pilot key from ./participantKeys.ts and may do only what PARTICIPANT_WRITE_PATHS allow.
 */
export type Caller = { kind: "admin" } | { kind: "participant"; keyId: string };

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the write guard on every request it lets through with a key. */
    aegisCaller?: Caller;
  }
}

/** Operator routes. Guarded for EVERY method, reads included: they list participants. */
export const ADMIN_PREFIX = "/v1/admin";

/**
 * The only writes a participant key may make. A list of paths on purpose, the opposite
 * of the method-scoped admin rule: a write route added later is closed to participants
 * until someone decides it should be open.
 */
export const PARTICIPANT_WRITE_PATHS: readonly string[] = [
  "/v1/agents/enroll",
  "/v1/intents",
  "/v1/intents/prepare",
  "/v1/intents/submit",
];

export interface ParticipantLookup {
  match(presented: string): { key_id: string; revoked_at: string | null } | undefined;
}

export type AccessDecision =
  | { outcome: "not-a-write" }
  | { outcome: "allowed"; caller: Caller }
  | { outcome: "writes-disabled" }
  | { outcome: "unauthorized"; revoked?: boolean }
  | { outcome: "forbidden"; caller: Caller };

const pathOf = (url: string): string => url.split(/[?#]/, 1)[0] ?? url;

export function isAdminPath(method: string, url: string): boolean {
  return method.toUpperCase() !== "OPTIONS" && isApiPath(pathOf(url), [ADMIN_PREFIX]);
}

/** Pure decision, so the policy is testable without a server. */
export function decideAccess(
  method: string,
  url: string,
  authorization: string | undefined,
  writeKey: string | undefined,
  participants?: ParticipantLookup,
): AccessDecision {
  const admin = isAdminPath(method, url);
  if (!admin && !isGuardedWrite(method, url)) return { outcome: "not-a-write" };
  // Fail closed: without the operator key nobody can issue participant keys either,
  // so a gateway with no AEGIS_WRITE_KEY accepts no writes at all.
  if (writeKey === undefined || writeKey === "") return { outcome: "writes-disabled" };
  const presented = bearerToken(authorization);
  if (presented === null) return { outcome: "unauthorized" };
  if (keyMatches(presented, writeKey)) return { outcome: "allowed", caller: { kind: "admin" } };

  const row = participants?.match(presented);
  if (!row) return { outcome: "unauthorized" };
  if (row.revoked_at !== null) return { outcome: "unauthorized", revoked: true };
  const caller: Caller = { kind: "participant", keyId: row.key_id };
  if (admin || !PARTICIPANT_WRITE_PATHS.includes(pathOf(url))) return { outcome: "forbidden", caller };
  return { outcome: "allowed", caller };
}

/** The Phase 1 single-key decision, kept for its callers and tests. */
export function classify(
  method: string,
  url: string,
  authorization: string | undefined,
  writeKey: string | undefined,
): WriteAuthOutcome {
  const d = decideAccess(method, url, authorization, writeKey);
  return d.outcome === "forbidden" ? "unauthorized" : d.outcome;
}

/**
 * Install the guard. Call BEFORE the routes it protects — an `onRequest` hook runs for
 * every request regardless of registration order, but keeping the call site next to
 * `registerConsole` keeps the two guards readable together.
 */
export function registerWriteAuth(
  app: FastifyInstance,
  writeKey: string | undefined,
  participants?: ParticipantLookup,
): void {
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const d = decideAccess(req.method, req.url, req.headers.authorization, writeKey, participants);
    if (d.outcome === "not-a-write") return;
    if (d.outcome === "allowed") {
      req.aegisCaller = d.caller;
      return;
    }

    if (d.outcome === "writes-disabled") {
      req.log.warn(
        { path: req.url, method: req.method },
        "write refused: AEGIS_WRITE_KEY is not set, so this gateway accepts no writes",
      );
      return reply.code(503).send({
        error: "writes_disabled",
        detail:
          "This gateway has no AEGIS_WRITE_KEY configured, so it accepts reads only. " +
          "Set it to enable intent submission and resolve. Reading decisions needs no key.",
      });
    }

    if (d.outcome === "forbidden") {
      req.log.warn(
        { path: req.url, method: req.method, participant: d.caller.kind === "participant" ? d.caller.keyId : null },
        "write refused: participant key used outside its scope",
      );
      return reply.code(403).send({
        error: "forbidden_for_participant_key",
        detail: `A participant key may only call ${PARTICIPANT_WRITE_PATHS.join(", ")}.`,
      });
    }

    req.log.warn(
      { path: req.url, method: req.method, revoked: d.revoked ?? false },
      "write refused: bad, missing or revoked key",
    );
    return reply
      .code(401)
      .header("www-authenticate", 'Bearer realm="aegis", charset="UTF-8"')
      .send(
        d.revoked
          ? { error: "key_revoked", detail: "This API key has been revoked. Ask the AEGIS team for a new one." }
          : {
              error: "unauthorized",
              detail: "Writes require `Authorization: Bearer <your AEGIS API key>`. Reads are public and need no key.",
            },
      );
  });
}
