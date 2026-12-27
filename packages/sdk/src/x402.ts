/**
 * Client side of the x402 `aegis` scheme (see apps/paid-api/src/x402.ts for the
 * server side). Types are duplicated rather than imported so the SDK depends on
 * nothing an outside developer would not install.
 */
export interface AegisPaymentRequirements {
  scheme: "aegis";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { contract: string; service_id: string; asset_id: string; nonce: string };
}

export interface PaymentRequiredBody {
  x402Version: number;
  error?: string;
  resource: { url: string; description?: string; mimeType?: string };
  accepts: { scheme: string }[];
}

export interface SettlementResponseBody {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  amount?: string;
  extensions?: { aegis?: { decision_id: string; contract: string } };
}

export const decodeB64Json = <T>(v: string | null): T | undefined => {
  if (!v) return undefined;
  try {
    return JSON.parse(Buffer.from(v, "base64").toString("utf8")) as T;
  } catch {
    return undefined;
  }
};

export const encodeB64Json = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

/** The policy said no (or not yet): nothing was paid and the request was not retried. */
export class PaymentRefusedError extends Error {
  constructor(
    readonly verdict: string,
    readonly reasonCode: string,
    readonly decisionId: string,
    readonly url: string,
  ) {
    super(`AEGIS ${verdict} (${reasonCode}) for ${url}; no payment was made`);
    this.name = "PaymentRefusedError";
  }
}
