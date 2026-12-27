# AEGIS SOW 2: acceptance evidence for Deliverables 1 and 2

This document is for the ambassador review of SOW 2 (Instaward follow-on). It maps each
test the SOW sets for Deliverable 1 and Deliverable 2 to its result and to the evidence
you can check yourself. Deliverable 3 (SDK and developer pilot) is still running and is
not covered here.

Everything runs on Stellar testnet. No real funds move.

| | |
|---|---|
| Contract | [`CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO`](https://stellar.expert/explorer/testnet/contract/CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO) |
| Source | <https://github.com/doanbachaegis/AEGIS-Phase-1>, branch `phase-2` |
| Gateway, settlement worker and console | <https://aegis-phase2-production.up.railway.app> |
| Sample paid API (x402) | <https://aegis-paid-api-production.up.railway.app> |
| Phase 1 deployment, unchanged | <https://aegis-production-2216.up.railway.app> |
| Runs | D1 on 2026-12-21 from 15:32 UTC, D2 on 2026-12-21 from 15:47 UTC |

## Summary (SOW section 6.2)

| Deliverable | Status | Comment |
|---|---|---|
| D1: Agent Keys, Destination Binding and Worker | Present | Every D1 target met: 20/20, 10/10, 10/10, 10/10. One change from the SOW wording on the memo, explained in D1.4 |
| D2: x402 Payment Gate | Present | 15/15 paid and served, 5/5 refused with no payment. Each payment is traced to its decision in the Phase 2 console, 15/15 (D2.4) |

---

## Deliverable 1: Agent-held keys, on-chain destination binding and settlement worker

### D1.1 Results against the SOW targets

| SOW 2 test | Target | Result |
|---|---|---|
| Intents signed by the agent's own key | 20 | **20 of 20**. The gateway held no agent key during the run (`agent_keys_held: false` on `/health`) |
| Settlements to a wrong destination, refused on chain | 10 of 10 refused | **10 of 10**. Each is a failed transaction on the ledger with contract error #13 `DestinationMismatch`; nothing moved |
| Approved decisions settled by the worker | 10 within 60 s | **10 of 10**. Maximum 30 s, median 25 s, measured from ledger close to ledger close |
| Replays of a settled decision | 10 of 10 refused | **10 of 10**. Contract error #9 `AlreadySettled`; merchant balance unchanged |

Also checked in the same run: all 20 decisions settled to their bound destination, and the
merchant's USDC balance rose by 16.10, the exact sum of the settled amounts.

### D1.2 Evidence

- `evidence/p2-d1/results.md`: the result table above, with a Stellar Expert link for every
  `authorize()`, `settle()`, refused and replay transaction.
- `evidence/p2-d1/run.ndjson`: one raw record per step of the run. The report is generated
  from it by `scripts/p2-d1-report.py`.
- Contract tests: `cargo test` in `contracts/authorization`, 63 tests, 0 failures. The ones
  added for D1 include `settle_refuses_a_wrong_destination_and_moves_nothing`,
  `settle_pays_the_bound_destination_from_the_treasury`,
  `rebinding_a_service_does_not_redirect_an_existing_approval`,
  `a_failed_transfer_rolls_back_the_settled_flag`, `non_owner_cannot_bind_a_service`,
  `double_settle_fails` and `settled_event_carries_the_memo_commitment`.
- Worker tests: `pnpm --filter @aegis/worker test`, 9 tests, including "reconciles a lost
  response by re-reading, and never pays twice".

Three transactions to open first:

| What | Transaction |
|---|---|
| Wrong destination, refused (B1) | [95b4a1fa50...](https://stellar.expert/explorer/testnet/tx/95b4a1fa500f9d0b548dd9cc99baa4c52e25739df2cac8f8db192b229911dc10) |
| The same decision, then paid by the worker to its bound account | [fcd88a9465...](https://stellar.expert/explorer/testnet/tx/fcd88a9465b865100db94bdfda590d246e55dabad96d2a7922fa80ba9ad46850) |
| Replay of a settled decision, refused | [15a002ea09...](https://stellar.expert/explorer/testnet/tx/15a002ea09afbffa5c7fdc051d81018b10e5b27544b5e093eab8e51a91ba58ef) |

### D1.3 What changed from Phase 1

- **Agents sign for themselves.** The agent calls `POST /v1/intents/prepare`, signs the
  returned authorization entry with its own key, and sends it to `POST /v1/intents/submit`.
  The gateway checks that the signed call is exactly `authorize` for the intent it was given,
  adds its own signature as caller and submits it. It never sees an agent key.
- **The contract decides where money may go.** The owner binds each service to one account
  with `set_service`. Every decision records that account, and `settle()` refuses any other.
- **The contract moves the money.** `settle()` checks the decision and pays from the treasury
  allowance in one invocation. Anyone may call it: the caller cannot choose the amount, the
  asset or the payee, and cannot pay twice. The worker's key only pays fees.

### D1.4 One change from the SOW wording: where the memo commitment lives

The SOW says the worker settles "with the Phase 1 MEMO_HASH". Since protocol 25, Stellar
rejects any memo on a transaction that invokes a smart contract, and `settle()` is a
contract invocation, so its transaction cannot carry a memo.

The commitment is kept with the same value and formula,
`sha256(intent_hash || policy_version || decision_id)`. The contract computes it and
publishes it in the `settled` event of the same invocation that moves the money. This
is stronger than the Phase 1 memo, which was written by whoever signed the payment. The
verifier checks it ("the settle event carries the same memo_hash"). Details are in
`DECISIONS.md` #12.

---

## Deliverable 2: x402 payment gate for agent API calls

### D2.1 Results against the SOW targets

| SOW 2 test | Target | Result |
|---|---|---|
| Paid calls through the x402 flow | 20 | **20** |
| Approved calls paid and served | 15 of 15 | **15 of 15**. Each settlement was checked independently by `aegis-verify-settlement`: 15 of 15 VERIFIED, 17 of 17 checks each |
| Refused calls with no payment | 5 of 5 | **5 of 5**: over budget x2 (`CapExceeded`), off whitelist x2 (`ServiceNotAllowed`), revoked agent x1 (`AgentRevoked`). Provider balance unchanged for each |

Also checked: after each refusal, the run tried to get the data anyway by presenting a
refused decision for a fresh challenge. The API refused all 5 (`decision_rejected_*`). The
provider received 0.75 USDC, the exact sum of the 15 prices served. Median time from first
request to data on a paid call was 15.0 s.

### D2.2 How a paid call works

1. The agent requests the resource. The API answers `402` with an `aegis` payment challenge
   carrying the price, the service id and a one-time nonce.
2. The agent asks AEGIS for a decision on an intent for that price and service, with the
   nonce as its reference, and signs its own authorization.
3. The contract decides. Only an Approved decision is settled, by the worker, to the account
   the contract binds to that service.
4. The agent repeats the request with the decision id and the intent. The API recomputes the
   intent hash, reads the decision from the contract and serves only if it is Approved,
   settled, paid to its own account, in its asset and at its price. Each decision is
   accepted once.

### D2.3 Evidence

- `evidence/p2-d2/results.md`: the result tables, with a Stellar Expert link for every
  settlement and every refusal probe.
- `evidence/p2-d2/run.ndjson`: one raw record per call. The report is generated from it by
  `scripts/p2-d2-report.py`.
- `evidence/p2-d2/verify/`: the 15 `aegis-verify-settlement` outputs, one per paid call, each
  ending in `VERDICT: VERIFIED`.
- `evidence/p2-d2/console/`: each of the 20 calls opened on the live console, with
  screenshots (D2.4).
- Live check: `curl -i https://aegis-paid-api-production.up.railway.app/v1/quote/XLM`
  answers `402` with a `payment-required` header. `docs/QUICKSTART.md` takes a new
  developer from no key to a paid call on it.
- The payment gate is a package API providers can use: `@aegis/provider`, guide in
  `docs/PROVIDER_QUICKSTART.md`. The sample API runs on it.

### D2.4 Tracing in the console, and one known gap

- **Tracing in the console: 15 of 15.** The SOW lists "each payment's memo traced to its
  decision in the Phase 1 console". The Phase 1 console stays on the Phase 1 contract, so
  the trace is in the same console deployed for Phase 2. A Phase 2 settlement has no
  transaction memo (D1.4), so the console finds the `settle()` call for the decision on the
  public ledger and compares the `memo_hash` in the contract's `settled` event with the
  contract's own `memo_hash()`. They match for all 15 paid calls, and the 5 refused calls
  show no settlement. This view was added after the run and checked on 2026-12-27.
  Results and a screenshot per call: `evidence/p2-d2/console/results.md`. Soroban RPC keeps
  events for a limited time; after that the console still links the transaction, and the
  screenshots keep the record of the event check.
- **One header in the run.** During the run, the API's `payment-response` header carried
  an empty settlement transaction hash for all 15 paid calls. Payment and verification were
  not affected: the API serves only after reading the decision as settled from the contract.
  The lookup that fills the header was fixed after the run. The settlement hashes in the
  report come from the contract's `settled` events.

---

## Check it yourself

Any settlement, from its transaction hash alone, using only public Horizon and Soroban RPC
data:

```sh
git clone https://github.com/doanbachaegis/AEGIS-Phase-1 && cd AEGIS-Phase-1
git checkout phase-2 && pnpm install && pnpm -r build
pnpm --filter @aegis/verifier exec aegis-verify-settlement --tx <settle tx hash>
```

The contract and worker tests:

```sh
cd contracts/authorization && cargo test
pnpm --filter @aegis/worker test
```

To regenerate the reports from the raw run records:

```sh
python3 scripts/p2-d1-report.py
python3 scripts/p2-d2-report.py
```
