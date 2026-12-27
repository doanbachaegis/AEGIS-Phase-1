/**
 * Issue, list and revoke pilot participant API keys (SOW 2, D3).
 *
 *   pnpm exec tsx scripts/p2-participant-keys.ts --issue "Alice, Acme" [--max-agents 3]
 *   pnpm exec tsx scripts/p2-participant-keys.ts --list
 *   pnpm exec tsx scripts/p2-participant-keys.ts --revoke <key_id>
 *
 * Options: --gateway <url> (default AEGIS_GATEWAY_URL from .env, else the deployed
 * Phase 2 gateway). Authenticates with AEGIS_WRITE_KEY from .env, the operator key.
 *
 * A new key is NOT printed: it goes to .data/participant-keys/<key_id>.txt (mode 600,
 * gitignored) so it never lands in a terminal log or a chat transcript. Send that file's
 * contents to the participant over a private channel, then delete it. The gateway keeps
 * only a SHA-256 and cannot show the key again; a lost key is revoked and reissued.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(".env", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [
      l.slice(0, l.indexOf("=")),
      l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, ""),
    ]),
) as Record<string, string>;
const argv = process.argv.slice(2);
const opt = (f: string): string | undefined =>
  argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined;

const gateway = (
  opt("--gateway") ??
  env.AEGIS_GATEWAY_URL ??
  "https://aegis-phase2-production.up.railway.app"
).replace(/\/$/, "");
const adminKey = env.AEGIS_WRITE_KEY;
if (!adminKey) throw new Error("AEGIS_WRITE_KEY is not set in .env");

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<any> {
  const res = await fetch(`${gateway}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${adminKey}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      `${method} ${path}: HTTP ${res.status} ${JSON.stringify(json)}`,
    );
  return json;
}

const summary = (k: any): string => {
  const agents =
    (k.agents as any[])
      .map((a) => `${a.agent_id}(${a.decisions})`)
      .join(", ") || "-";
  return `${k.key_id}  ${k.revoked_at ? "REVOKED" : "active "}  max ${k.max_agents}  ${k.label}  agents: ${agents}`;
};

async function main(): Promise<void> {
  const issue = opt("--issue");
  const revoke = opt("--revoke");
  if (issue) {
    const maxAgents = opt("--max-agents");
    const k = await call("POST", "/v1/admin/keys", {
      label: issue,
      ...(maxAgents ? { max_agents: Number(maxAgents) } : {}),
    });
    mkdirSync(".data/participant-keys", { recursive: true });
    const file = `.data/participant-keys/${k.key_id}.txt`;
    writeFileSync(
      file,
      [
        `# AEGIS pilot API key for: ${k.label}`,
        `# Gateway: ${gateway}`,
        `# Enrolls up to ${k.max_agents} agents. Keep it private; it cannot be shown again.`,
        `AEGIS_GATEWAY_URL=${gateway}`,
        `AEGIS_API_KEY=${k.api_key}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
    console.log(
      `issued ${k.key_id} for "${k.label}" (max ${k.max_agents} agents)`,
    );
    console.log(
      `key written to ${file}: send it privately, then delete the file`,
    );
  } else if (revoke) {
    console.log(
      summary(
        await call(
          "POST",
          `/v1/admin/keys/${encodeURIComponent(revoke)}/revoke`,
        ),
      ),
    );
  } else if (argv.includes("--list")) {
    const { keys } = await call("GET", "/v1/admin/keys");
    if (keys.length === 0) console.log("no participant keys");
    for (const k of keys) console.log(summary(k));
  } else {
    console.log(
      "usage: --issue <label> [--max-agents n] | --list | --revoke <key_id>  [--gateway url]",
    );
    process.exit(2);
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
