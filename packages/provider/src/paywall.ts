/**
 * `AegisPaywall`: put an AEGIS x402 price on any HTTP endpoint.
 *
 *   const paywall = new AegisPaywall({ contractId, payTo });
 *   await paywall.checkBindings(["my-api"]);          // once, at boot
 *   const r = await paywall.handle(path, { serviceId: "my-api", price: "0.05" }, header);
 *   // r.kind: "challenge" -> answer 402 with r.headers
 *   //         "error"     -> answer r.status with r.body
 *   //         "paid"      -> serve, adding r.headers
 *
 * Framework-neutral; `paywall.middleware()` adapts it to Express, Connect and plain
 * node:http. The provider holds no secret: payment is proven by an Approved,
 * settled decision read from the contract, paid by the contract to `payTo`.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Asset } from "@aegis/bindings";
import { parseAmount } from "@aegis/canonical";
import { RpcDecisionReader } from "./chain.js";
import { ChallengeBook, verifyPayment, type DecisionReader } from "./verify.js";
import {
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  HEADER_SIGNATURE,
  NETWORK,
  SCHEME,
  X402_VERSION,
  decodeHeader,
  encodeHeader,
  type PaymentPayload,
  type PaymentRequired,
  type SettlementResponse,
} from "./x402.js";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
/** The AEGIS pilot's settlement asset. */
export const TESTNET_USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export interface PaywallOptions {
  /** The AEGIS contract that must hold the decision. */
  contractId: string;
  /** Your Stellar account. The contract must bind each of your service ids to it. */
  payTo: string;
  /** "CODE:ISSUER". Defaults to the pilot's testnet USDC. */
  asset?: string;
  rpcUrl?: string;
  networkPassphrase?: string;
  /** How long a 402 challenge stays payable. Default 300 s. */
  challengeTtlSeconds?: number;
  /** Override the chain reader (tests). Defaults to reading the contract over RPC. */
  reader?: DecisionReader & { boundDestination?(serviceId: string): Promise<string | undefined> };
  now?: () => number;
}

export interface Price {
  /** The AEGIS service_id this endpoint is sold under, e.g. "my-weather-api". */
  serviceId: string;
  /** Decimal string, at most 7 places, e.g. "0.05". */
  price: string;
  description?: string;
  mimeType?: string;
}

export interface PaidCall {
  decisionId: string;
  /** The agent's account. */
  payer: string;
  /** Stroops, as a decimal string. */
  amount: string;
  /** The settle() transaction, when the RPC could find it. */
  settlementTx: string | undefined;
}

export type PaywallResult =
  | { kind: "challenge"; status: 402; headers: Record<string, string>; body: Record<string, never>; reason?: string }
  | { kind: "error"; status: number; headers: Record<string, string>; body: { error: string } }
  | { kind: "paid"; headers: Record<string, string>; payment: PaidCall };

export class AegisPaywall {
  readonly contractId: string;
  readonly payTo: string;
  readonly assetId: string;
  readonly assetSac: string;
  private readonly ttl: number;
  private readonly reader: NonNullable<PaywallOptions["reader"]>;
  private readonly book = new ChallengeBook();
  private readonly now: () => number;

  constructor(opts: PaywallOptions) {
    const passphrase = opts.networkPassphrase ?? TESTNET_PASSPHRASE;
    this.contractId = opts.contractId;
    this.payTo = opts.payTo;
    this.assetId = opts.asset ?? TESTNET_USDC;
    const [code, issuer] = this.assetId.split(":");
    if (!code || !issuer) throw new Error(`asset must be "CODE:ISSUER", got "${this.assetId}"`);
    this.assetSac = new Asset(code, issuer).contractId(passphrase);
    this.ttl = opts.challengeTtlSeconds ?? 300;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.reader =
      opts.reader ??
      new RpcDecisionReader({
        rpcUrl: opts.rpcUrl ?? TESTNET_RPC,
        networkPassphrase: passphrase,
        contractId: opts.contractId,
        readAs: opts.payTo,
      });
  }

  /**
   * Throw unless the contract binds every service id to `payTo`. Call it at boot:
   * a 402 naming an account the contract will not pay can never be satisfied.
   */
  async checkBindings(serviceIds: string[]): Promise<void> {
    if (!this.reader.boundDestination) return;
    for (const id of serviceIds) {
      const bound = await this.reader.boundDestination(id);
      if (bound !== this.payTo) {
        throw new Error(
          bound
            ? `the contract pays ${id} to ${bound}, not to ${this.payTo}`
            : `${id} is not bound on the AEGIS contract yet; ask the AEGIS owner to bind it to ${this.payTo}`,
        );
      }
    }
  }

  /**
   * Decide one request. `resource` identifies what is being bought, normally the
   * URL path; a payment is only accepted for the resource its challenge named.
   */
  async handle(resource: string, price: Price, paymentHeader: string | undefined): Promise<PaywallResult> {
    if (paymentHeader === undefined) return this.challenge(resource, price);
    const payment = decodeHeader<PaymentPayload>(paymentHeader);
    const v = await verifyPayment(payment, resource, this.book, this.reader, this.now());
    if (!v.ok) {
      if (v.status === 402) return this.challenge(resource, price, v.reason);
      return { kind: "error", status: v.status, headers: {}, body: { error: v.reason } };
    }
    const decisionId = payment!.payload.decision_id;
    const settlement: SettlementResponse = {
      success: true,
      transaction: v.settlementTx ?? "",
      network: NETWORK,
      payer: v.decision.agent,
      amount: v.decision.amount.toString(),
      extensions: { aegis: { decision_id: decisionId, contract: this.contractId } },
    };
    return {
      kind: "paid",
      headers: { [HEADER_RESPONSE]: encodeHeader(settlement) },
      payment: {
        decisionId,
        payer: v.decision.agent,
        amount: v.decision.amount.toString(),
        settlementTx: v.settlementTx,
      },
    };
  }

  private challenge(resource: string, price: Price, error?: string): PaywallResult {
    const nonce = randomBytes(16).toString("hex");
    const body: PaymentRequired = {
      x402Version: X402_VERSION,
      ...(error ? { error } : {}),
      resource: {
        url: resource,
        description: price.description ?? resource,
        mimeType: price.mimeType ?? "application/json",
      },
      accepts: [
        {
          scheme: SCHEME,
          network: NETWORK,
          amount: parseAmount(price.price).toString(),
          asset: this.assetSac,
          payTo: this.payTo,
          maxTimeoutSeconds: this.ttl,
          extra: { contract: this.contractId, service_id: price.serviceId, asset_id: this.assetId, nonce },
        },
      ],
    };
    this.book.issue({ requirements: body.accepts[0]!, resource, expiresAt: this.now() + this.ttl });
    return {
      kind: "challenge",
      status: 402,
      headers: { [HEADER_REQUIRED]: encodeHeader(body) },
      body: {},
      ...(error ? { reason: error } : {}),
    };
  }

  /**
   * Middleware for Express, Connect or node:http. `priceFor` returns the price of
   * a request, or undefined to let it through free. On a paid call the payment is
   * at `req.aegisPayment` and `next()` runs your handler.
   */
  middleware(priceFor: (req: IncomingMessage) => Price | undefined) {
    return (req: IncomingMessage & { aegisPayment?: PaidCall }, res: ServerResponse, next: (err?: unknown) => void) => {
      const price = priceFor(req);
      if (!price) return next();
      // Express rewrites req.url under a mount point; originalUrl is the full path.
      const url = (req as { originalUrl?: string }).originalUrl ?? req.url ?? "/";
      const resource = url.split("?")[0]!;
      const header = req.headers[HEADER_SIGNATURE];
      this.handle(resource, price, typeof header === "string" ? header : undefined).then(
        (r) => {
          for (const [k, val] of Object.entries(r.headers)) res.setHeader(k, val);
          if (r.kind === "paid") {
            req.aegisPayment = r.payment;
            return next();
          }
          res.statusCode = r.status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(r.body));
        },
        (e: unknown) => next(e),
      );
    };
  }
}
