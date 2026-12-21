# AEGIS for API providers (Stellar testnet)

Charge AI agents per call for your API. An agent pays only when its owner's
spending policy approves the payment, and the money is paid to your Stellar
account by the AEGIS smart contract, not by the agent. You hold no keys and run
no wallet code: before serving a call, you check on chain that it was paid.

The protocol is x402: your endpoint answers `402 Payment Required` with a price,
the agent pays through AEGIS and retries with proof, and you serve.

## 1. Get set up (once)

1. Create a testnet account and add a trustline to testnet USDC
   (`USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). Any wallet
   that supports testnet works, or `stellar keys generate` and
   `stellar tx new change-trust` with the stellar CLI.
2. Pick a service id for your API: lowercase letters, digits and dashes, for
   example `acme-weather`.
3. Send the AEGIS team your service id and your account address (G...). We bind
   the service to your account on the contract and allow it for the pilot
   agents. From then on the contract can pay for your service only to you.

You will get the contract id back. Pilot value:
`CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO`.

## 2. Install

```sh
git clone <repo-url> aegis && cd aegis
pnpm install
pnpm --filter @aegis/provider... build
```

## 3. Run the example

```sh
export AEGIS_CONTRACT_ID=CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO
export PAY_TO=<your G... account>
export SERVICE_ID=acme-weather

pnpm --filter @aegis/provider exec tsx examples/weather-api.ts
```

`GET /forecast/:city` now costs 0.05 USDC; everything else is free. If the
service is not bound to your account yet, the server says so and does not start.

## 4. Add it to your own API

Express, Connect or plain `node:http`:

```ts
import { AegisPaywall } from "@aegis/provider";

const paywall = new AegisPaywall({ contractId: process.env.AEGIS_CONTRACT_ID!, payTo: process.env.PAY_TO! });
await paywall.checkBindings(["acme-weather"]);

app.use(
  paywall.middleware((req) =>
    req.url?.startsWith("/forecast/") ? { serviceId: "acme-weather", price: "0.05" } : undefined,
  ),
);

app.get("/forecast/:city", (req, res) => {
  // Only reached once paid. req.aegisPayment = { decisionId, payer, amount, settlementTx }
  res.json({ city: req.params.city, forecast: "sunny" });
});
```

Any other framework: call `handle()` and turn the result into a response.

```ts
const r = await paywall.handle(path, { serviceId: "acme-weather", price: "0.05" }, request.headers["payment-signature"]);
// r.kind === "challenge": reply r.status (402) with r.headers
// r.kind === "error":     reply r.status with r.body
// r.kind === "paid":      add r.headers and serve; r.payment says who paid
```

The price is per path: a payment is accepted only for the path its challenge
named, and only once.

## What is checked before you serve

For every paid call, against the contract, not against AEGIS servers:

- the decision is Approved and already settled
- it was paid to your account, in testnet USDC, at exactly your price
- it was made for this call: the agent's intent names your challenge's one-time
  nonce, and its hash matches the decision
- it has not been used before

A refused or unpaid decision never gets data. The response to a paid call carries
a `PAYMENT-RESPONSE` header with the settlement transaction, which anyone can
check on stellar.expert or with `aegis-verify-settlement --tx <hash>`.

## Limits in the pilot

- Testnet only. No real money moves.
- Open challenges live in memory: restarting your server voids unanswered 402s
  (agents just retry), and running several instances needs sticky routing until
  a shared store is added.
- The contract pays from the AEGIS pilot treasury, within each agent's policy.

Questions and feedback: tell the AEGIS team. The feedback form takes five
minutes and directly decides what we fix next.
