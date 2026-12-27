/**
 * x402 v2 wire types, as used by AEGIS (SOW 2, D2).
 *
 * Transport: HTTP 402 with a base64 JSON `PAYMENT-REQUIRED` header; the client
 * retries with a base64 JSON `PAYMENT-SIGNATURE` header; a served response
 * carries a base64 JSON `PAYMENT-RESPONSE` header.
 *
 * Scheme `aegis`. The standard Stellar `exact` scheme has the client sign a SAC
 * transfer from its own account, which is precisely the ungoverned path AEGIS
 * exists to close. Under `aegis` the payer is the AEGIS contract: the client
 * proves payment with a `decision_id` whose decision is Approved and settled on
 * chain to this API's bound account, and with the intent preimage that ties the
 * decision to this one challenge (its `client_ref` is the challenge nonce).
 */
export const X402_VERSION = 2;
export const SCHEME = "aegis";
export const NETWORK = "stellar:testnet";

export const HEADER_REQUIRED = "payment-required";
export const HEADER_SIGNATURE = "payment-signature";
export const HEADER_RESPONSE = "payment-response";

export interface PaymentRequirements {
  scheme: typeof SCHEME;
  network: string;
  /** Atomic units (stroops), decimal string. */
  amount: string;
  /** The asset's SAC address. */
  asset: string;
  /** The service's destination as bound on chain by set_service. */
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    /** The AEGIS contract that must hold the decision. */
    contract: string;
    service_id: string;
    /** The canonical "CODE:ISSUER" string the intent must carry. */
    asset_id: string;
    /** Single use. The intent's client_ref must equal it. */
    nonce: string;
  };
}

export interface PaymentRequired {
  x402Version: typeof X402_VERSION;
  error?: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: PaymentRequirements[];
}

/** The intent preimage, field names as POST /v1/intents takes them. */
export interface WireIntent {
  agent_id: string;
  service_id: string;
  asset: string;
  amount: string;
  purpose: string;
  client_ref: string;
}

export interface PaymentPayload {
  x402Version: typeof X402_VERSION;
  accepted: PaymentRequirements;
  payload: { decision_id: string; intent: WireIntent };
}

export interface SettlementResponse {
  success: boolean;
  /** The settle() transaction, found on chain by the API itself. */
  transaction: string;
  network: string;
  payer?: string;
  errorReason?: string;
  amount?: string;
  extensions?: { aegis: { decision_id: string; contract: string } };
}

export const encodeHeader = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

export function decodeHeader<T>(v: string | undefined): T | undefined {
  if (!v) return undefined;
  try {
    return JSON.parse(Buffer.from(v, "base64").toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
