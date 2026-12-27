# AEGIS quickstart (Stellar testnet)

AEGIS lets an AI agent pay for things on Stellar under a spending policy that a
smart contract enforces. Your agent keeps its own key. For each payment it asks
the contract for a decision; only an Approved decision is paid, and only to the
account the service has bound on chain.

This guide takes you from no key to a paid API call. It takes about ten minutes.

## What you need

- Node.js 22 or newer and pnpm 9 or newer
- The pilot values from the AEGIS team:
  - `AEGIS_GATEWAY_URL`: the gateway
  - `AEGIS_API_KEY`: your own pilot API key. It is issued to you alone: do not
    share it. It enrolls up to 3 agents, and it can submit payments only for the
    agents you enrolled with it
  - `PAID_API_URL`: the sample paid API

Everything runs on testnet. No real money moves.

## 1. Install

```sh
git clone <repo-url> aegis && cd aegis
pnpm install
pnpm --filter @aegis/canonical --filter @aegis/sdk build
```

## 2. Run the example

Pick an agent id: 3 to 48 characters, lowercase letters, digits and dashes.

```sh
export AEGIS_GATEWAY_URL=<gateway-url>
export AEGIS_API_KEY=<your-api-key>
export PAID_API_URL=<paid-api-url>
export AEGIS_AGENT_ID=acme-research-bot

pnpm --filter @aegis/sdk exec tsx examples/quickstart.ts
```

The first run prints a new secret key. Save it as `AEGIS_AGENT_SECRET` and
reuse it: your agent id is bound to that key and cannot move to another one.

The example does three things:

1. Creates your agent's testnet account through friendbot. The contract checks
   your signature against that account, so it has to exist.
2. Enrolls your key. The gateway registers the pilot policy for it on chain.
3. Calls `GET /v1/quote/XLM` on the paid API, which costs 0.05 USDC.

Expected output, shortened:

```
account: created
enroll: registered <tx hash>
HTTP 200 in 9000 ms
data: { symbol: 'XLM', ... }
decision: 3f1c...
paid 0.05 USDC to GBOP...
settlement tx: 81a7...
```

## 3. Use it in your own agent

```ts
import { AegisAgent, PaymentRefusedError } from "@aegis/sdk";

const agent = new AegisAgent({
  gatewayUrl: process.env.AEGIS_GATEWAY_URL!,
  apiKey: process.env.AEGIS_API_KEY!,
  agentId: "acme-research-bot",
  secretKey: process.env.AEGIS_AGENT_SECRET!,
});

// Any endpoint that answers 402 with the "aegis" x402 scheme:
try {
  const { response, payment } = await agent.fetchPaid(url, {}, { maxPrice: "0.50" });
  console.log(await response.json(), payment?.settlement?.transaction);
} catch (e) {
  if (e instanceof PaymentRefusedError) {
    // The policy said no and nothing was paid. e.reasonCode says why.
  }
}

// Or ask for a decision directly, for a payment that is not an HTTP call:
const d = await agent.authorize({
  serviceId: "aegis-data-api",
  asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  amount: "0.25",
  purpose: "nightly market snapshot",
  clientRef: "job-2026-12-21-01",
});
if (d.verdict === "Approved") await agent.waitForSettlement(d.decisionId);
```

`clientRef` makes an intent unique. Sending the same intent twice returns the
first decision; it is never paid twice.

## The pilot policy

Every pilot agent gets the same policy. You can see it in the enroll response.

| Rule | Value |
|---|---|
| Services | `aegis-data-api` only |
| Asset | testnet USDC |
| Largest single payment | 1 USDC |
| Total per 24 hours | 5 USDC |
| Needs a human approval above | 0.5 USDC |

The paid API also sells `/v1/premium/...` under `aegis-premium-api`, which the
pilot policy does not allow, and `/v1/report/...` at 60 USDC, above the cap.
Try them: you get `PaymentRefusedError` and nothing is paid.

## What the reason codes mean

| Reason code | Meaning |
|---|---|
| `Ok` | Approved |
| `ServiceNotAllowed` | The service is not on your whitelist |
| `CapExceeded` | Above the single-payment cap |
| `WindowCapExceeded` | Above the 24-hour total |
| `PendingApproval` | Needs a human approval; the verdict is `RequiresApproval` until the owner decides |
| `OwnerRejected` | The owner turned down a payment that needed approval |
| `AgentRevoked` | The owner revoked your agent |
| `AssetMismatch` | Not the policy asset |
| `DestinationNotBound` | The service has no bound account on chain |

## Check anything yourself

Every decision and every payment is on chain. `GET <gateway>/v1/agents` lists
which agent id belongs to which key. To check a payment from its transaction
hash alone:

```sh
pnpm --filter @aegis/verifier exec aegis-verify-settlement --tx <hash>
```

## When something goes wrong

| Error | Fix |
|---|---|
| `401 unauthorized` | Check `AEGIS_API_KEY` |
| `401 key_revoked` | Your key was revoked. Ask the AEGIS team for a new one |
| `403 agent_not_yours` | That agent id was enrolled with another API key. Use one of yours |
| `403 forbidden_for_participant_key` | A pilot key enrolls agents and submits payments, nothing else |
| `participant_full` | Your key has enrolled its agents. Ask the AEGIS team for more |
| `bad_signature` on enroll | `AEGIS_AGENT_SECRET` does not match the key you enrolled |
| `agent_id_taken` | That id belongs to another key. Pick a new id |
| `pilot_full` | The pilot is full. Tell the AEGIS team |
| `settlement_timeout` | The settlement worker is behind. Retry `waitForSettlement` |

Questions and feedback: tell the AEGIS team. The feedback form takes five
minutes and directly decides what we fix next.
