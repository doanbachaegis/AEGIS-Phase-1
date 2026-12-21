import { pathToFileURL } from "node:url";
import { Asset } from "@aegis/bindings";
import { parseAmount } from "@aegis/canonical";
import { buildApp, type Product } from "./app.js";
import { RpcDecisionReader } from "./chain.js";

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== "production") {
    try {
      process.loadEnvFile(".env");
    } catch {
      /* optional */
    }
  }
  const need = (k: string): string => {
    const v = process.env[k]?.trim();
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const passphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
  const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
  const contractId = need("CONTRACT_ID");
  const assetId = process.env.PAID_API_ASSET ?? "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
  const [code, issuer] = assetId.split(":") as [string, string];
  const payTo = need("PAID_API_PAY_TO");
  // Three products, so a run can exercise every refusal: a cheap quote, a report priced
  // above a pilot agent's per-intent cap, and a premium feed sold under a service most
  // agents are not whitelisted for.
  const products: Product[] = [
    { name: "quote", description: "Synthetic quote", serviceId: "aegis-data-api", priceStroops: parseAmount(process.env.PAID_API_QUOTE_PRICE ?? "0.05"), payTo },
    { name: "report", description: "Synthetic research report", serviceId: "aegis-data-api", priceStroops: parseAmount(process.env.PAID_API_REPORT_PRICE ?? "60"), payTo },
    { name: "premium", description: "Synthetic premium feed", serviceId: "aegis-premium-api", priceStroops: parseAmount(process.env.PAID_API_PREMIUM_PRICE ?? "0.10"), payTo },
  ];

  const chain = new RpcDecisionReader({ rpcUrl, networkPassphrase: passphrase, contractId, readAs: payTo });
  // Refuse to start if the contract would pay somewhere else: a 402 that names an
  // account the contract will not pay is a challenge nobody can ever satisfy.
  for (const p of products) {
    const bound = await chain.boundDestination(p.serviceId);
    if (bound !== p.payTo) {
      throw new Error(`contract binds ${p.serviceId} to ${String(bound)}, but this API would ask for ${p.payTo}`);
    }
  }

  const app = buildApp(
    {
      contractId,
      assetId,
      assetSac: new Asset(code, issuer).contractId(passphrase),
      products,
      challengeTtlSeconds: Number(process.env.PAID_API_CHALLENGE_TTL ?? 300),
    },
    chain,
  );
  await app.listen({ port: Number(process.env.PAID_API_PORT ?? process.env.PORT ?? 8788), host: "0.0.0.0" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
