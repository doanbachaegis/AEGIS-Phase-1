#!/usr/bin/env bash
# Phase 2 bootstrap on testnet: deploy the contract with destination binding and
# contract-executed settlement, and wire it up.
#
#   bash scripts/p2-bootstrap.sh            # deploy a new instance
#   P2_CONTRACT_ID=C... bash scripts/p2-bootstrap.sh   # re-run the wiring on an existing one
#
# Reads OWNER_SECRET, OPERATOR_SECRET, EXECUTOR_SECRET, EXECUTOR_ACCOUNT,
# MERCHANT_ACCOUNT, USDC_SAC_ADDRESS from .env. Never prints a secret.
#
# What it sets up (DECISIONS.md #11):
#   - set_operator(operator)          the gateway submits authorize() as this account
#   - set_treasury(EXECUTOR_ACCOUNT)  the Phase 1 settlement account keeps holding the USDC
#   - set_service(svc, MERCHANT)      for both Phase 1 services
#   - register_agent(agent-1)         the Phase 1 policy, unchanged
#   - SAC approve(treasury -> contract)   the allowance settle() pays from
#   - a fresh, friendbot-funded worker key that only pays fees (WORKER_SECRET)
set -euo pipefail
cd "$(dirname "$0")/.."

# .env holds a JSON value (AGENT_SECRETS) that a shell `source` would mangle, so read
# only the scalar keys this script needs.
envget() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
OWNER_SECRET=$(envget OWNER_SECRET)
OPERATOR_SECRET=$(envget OPERATOR_SECRET)
EXECUTOR_SECRET=$(envget EXECUTOR_SECRET)
EXECUTOR_ACCOUNT=$(envget EXECUTOR_ACCOUNT)
MERCHANT_ACCOUNT=$(envget MERCHANT_ACCOUNT)
USDC_SAC=$(envget USDC_SAC_ADDRESS)
AGENT_1=GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH
NET=(--network testnet)

# Key derivation through the workspace's own SDK (resolved from apps/gateway).
kp() { (cd apps/gateway && node --input-type=module -e "import {Keypair} from '@aegis/bindings'; $1" "${@:2}"); }
pubkey() { kp "console.log(Keypair.fromSecret(process.argv[1]).publicKey())" "$1"; }
OWNER=$(pubkey "$OWNER_SECRET")
OPERATOR=$(pubkey "$OPERATOR_SECRET")

invoke() { stellar contract invoke --id "$CID" "${NET[@]}" --source-account "$OWNER_SECRET" -- "$@"; }

echo "owner    $OWNER"
echo "operator $OPERATOR"
echo "treasury $EXECUTOR_ACCOUNT"
echo "merchant $MERCHANT_ACCOUNT"

if [[ -z "${P2_CONTRACT_ID:-}" ]]; then
  cargo build -p aegis-authorization --target wasm32v1-none --release >/dev/null
  CID=$(stellar contract deploy --wasm target/wasm32v1-none/release/aegis_authorization.wasm \
    "${NET[@]}" --source-account "$OWNER_SECRET")
  echo "deployed $CID"
  # A SEPARATE call: `deploy -- init` would run nothing (README, "Deploy + bindings").
  invoke init --owner "$OWNER"
else
  CID=$P2_CONTRACT_ID
  echo "reusing  $CID"
fi

invoke set_operator --operator "$OPERATOR"
invoke set_treasury --treasury "$EXECUTOR_ACCOUNT"
for svc in openai-api anthropic-api; do
  invoke set_service --service_id "$svc" --destination "$MERCHANT_ACCOUNT"
done

POLICY=$(cat <<JSON
{"version":1,"owner":"$OWNER","agent":"$AGENT_1",
 "allowed_services":["openai-api","anthropic-api"],"allowed_asset":"$USDC_SAC",
 "per_intent_cap":"500000000","cumulative_window_cap":"2000000000","window_seconds":86400,
 "approval_threshold":"250000000","status":0}
JSON
)
if ! invoke get_policy --agent "$AGENT_1" --send=no >/dev/null 2>&1; then
  invoke register_agent --policy "$POLICY"
fi

# The allowance is the ceiling on what the contract can ever move from the treasury.
# 500 USDC, valid for ~29 days of ledgers; re-run to refresh it.
LATEST=$(curl -s -X POST https://soroban-testnet.stellar.org -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["sequence"])')
stellar contract invoke --id "$USDC_SAC" "${NET[@]}" --source-account "$EXECUTOR_SECRET" -- \
  approve --from "$EXECUTOR_ACCOUNT" --spender "$CID" --amount 5000000000 --live_until_ledger $((LATEST + 500000))
echo "allowance $(stellar contract invoke --id "$USDC_SAC" "${NET[@]}" --source-account "$EXECUTOR_SECRET" --send=no -- \
  allowance --from "$EXECUTOR_ACCOUNT" --spender "$CID")"

# The worker's fee account. Created once; its secret goes to .env and nowhere else.
if ! grep -q '^WORKER_SECRET=S' .env; then
  WORKER_SECRET=$(kp "console.log(Keypair.random().secret())")
  WORKER=$(pubkey "$WORKER_SECRET")
  curl -s "https://friendbot.stellar.org/?addr=$WORKER" >/dev/null
  printf '\n# Phase 2 settlement worker: pays fees only (DECISIONS.md #11)\nWORKER_SECRET=%s\n' "$WORKER_SECRET" >> .env
  echo "worker   $WORKER (funded, secret written to .env)"
fi

echo
echo "P2_CONTRACT_ID=$CID"
