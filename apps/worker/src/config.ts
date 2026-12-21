import { Keypair } from "@aegis/bindings";

export interface WorkerConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /** Pays the fee for settle(). Holds no spending power: settle() pays from the treasury allowance. */
  worker: Keypair;
  intervalMs: number;
  lookbackLedgers: number;
  txTimeoutSeconds: number;
}

const need = (env: NodeJS.ProcessEnv, key: string): string => {
  const v = env[key]?.trim();
  if (!v) throw new Error(`${key} is required`);
  return v;
};

const int = (env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number => {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer in [${min}, ${max}]`);
  return n;
};

/** Returns `undefined` when WORKER_SECRET is unset: the worker is optional in the gateway. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig | undefined {
  const secret = env.WORKER_SECRET?.trim();
  if (!secret) return undefined;
  return {
    rpcUrl: env.RPC_URL?.trim() || "https://soroban-testnet.stellar.org",
    networkPassphrase: env.NETWORK_PASSPHRASE?.trim() || "Test SDF Network ; September 2015",
    contractId: need(env, "CONTRACT_ID"),
    worker: Keypair.fromSecret(secret),
    intervalMs: int(env, "WORKER_INTERVAL_MS", 3_000, 500, 600_000),
    lookbackLedgers: int(env, "WORKER_LOOKBACK_LEDGERS", 17_280, 1, 120_000),
    txTimeoutSeconds: int(env, "TX_TIMEOUT_SECONDS", 60, 10, 600),
  };
}
