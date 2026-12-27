#!/usr/bin/env node
/**
 * aegis-verify-settlement: verify a Phase 2 settlement from its transaction hash.
 *
 *   aegis-verify-settlement --tx <hash> [--contract C...] [--registry services.json]
 *                           [--horizon URL] [--rpc URL] [--network PASSPHRASE] [--json]
 *
 * No receipt: in Phase 2 the contract pays, so everything worth checking is on
 * the ledger. Exit codes as aegis-verify: 0 VERIFIED, 1 FAILED, 2 USAGE,
 * 3 UNAVAILABLE.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { connect } from "./chain.js";
import { SourceUnavailableError } from "./horizon.js";
import { loadRegistry, type ServiceRegistry } from "./registry.js";
import { renderJson, renderReport } from "./report.js";
import { settlementChecks, type InvokeOperation } from "./settlement.js";
import { EXIT, exitCodeFor, unavailable, verdictFor, type Check } from "./types.js";
import type { VerifyReport } from "./verify.js";

const USAGE = `usage: aegis-verify-settlement --tx <hash> [--contract C...] [--registry path]
                               [--horizon url] [--rpc url] [--network passphrase] [--json]
`;

function args(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const key = a.slice(2);
    if (key === "json" || key === "help") out[key] = true;
    else {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      out[key] = v;
    }
  }
  return out;
}

async function horizonJson(url: string): Promise<Record<string, unknown> | "not-found"> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new SourceUnavailableError(`Horizon unreachable: ${url}`, { cause: e });
  }
  if (res.status === 404) return "not-found";
  if (!res.ok) throw new SourceUnavailableError(`Horizon answered ${res.status} for ${url}`);
  return (await res.json()) as Record<string, unknown>;
}

async function main(): Promise<number> {
  let a: Record<string, string | true>;
  try {
    a = args(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`aegis-verify-settlement: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (a.help) {
    process.stdout.write(USAGE);
    return EXIT.VERIFIED;
  }
  const tx = typeof a.tx === "string" ? a.tx.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(tx)) {
    process.stderr.write(`aegis-verify-settlement: --tx must be a 64-hex transaction hash\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  const registryPath = typeof a.registry === "string" ? resolve(a.registry) : resolve("services.json");
  let registry: ServiceRegistry | undefined;
  if (existsSync(registryPath)) registry = loadRegistry(registryPath);

  const contract = typeof a.contract === "string" ? a.contract : registry?.contractId;
  if (!contract) {
    process.stderr.write("aegis-verify-settlement: no --contract and no registry naming one\n");
    return EXIT.USAGE;
  }
  const horizon = (typeof a.horizon === "string" ? a.horizon : "https://horizon-testnet.stellar.org").replace(/\/+$/, "");
  const rpcUrl = typeof a.rpc === "string" ? a.rpc : "https://soroban-testnet.stellar.org";
  const network = typeof a.network === "string" ? a.network : "Test SDF Network ; September 2015";

  let checks: Check[];
  try {
    const txBody = await horizonJson(`${horizon}/transactions/${tx}`);
    if (txBody === "not-found") {
      checks = [{ id: "tx.successful", source: "horizon", title: "the transaction exists and succeeded", status: "fail", detail: "Horizon has no such transaction" }];
    } else {
      const opsBody = await horizonJson(`${horizon}/transactions/${tx}/operations?limit=200`);
      const records =
        opsBody === "not-found"
          ? []
          : (((opsBody["_embedded"] as Record<string, unknown>)?.["records"] as InvokeOperation[]) ?? []);
      const chain = await connect(contract, rpcUrl, network);
      checks = await settlementChecks({
        txHash: tx,
        contractId: contract,
        networkPassphrase: network,
        rpcUrl,
        successful: txBody["successful"] === true,
        ops: records,
        chain,
        registry,
      });
    }
  } catch (e) {
    checks = [unavailable("source", "horizon", "public sources reachable", (e as Error).message)];
  }

  const exitCode = exitCodeFor(checks);
  const report: VerifyReport = {
    tx,
    receiptPath: "(none: Phase 2 settlements are verified from the ledger alone)",
    strict: false,
    resolved: { horizon, rpc: rpcUrl, contract, networkPassphrase: network, registry: registry ? registryPath : null },
    checks,
    verdict: verdictFor(exitCode),
    exitCode,
  };
  process.stdout.write(a.json ? renderJson(report) + "\n" : renderReport(report));
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e);
    process.exit(EXIT.UNAVAILABLE);
  },
);
