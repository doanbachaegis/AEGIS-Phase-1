#!/usr/bin/env bash
# SOW 2, D2 setup on testnet. Idempotent; run after p2-bootstrap.sh.
#
#   - a provider account for the sample paid API, funded, with a USDC trustline
#     (a SAC transfer to a classic account needs one)
#   - set_service("aegis-data-api", provider)
#   - agent-1's policy, version bumped, now also whitelisting aegis-data-api
#   - agent-2: a second agent with its own key, registered so the run can revoke it
#
# New secrets go to .env only: PROVIDER_SECRET (trustline only), AGENT_2_SECRET
# (the agent's own key, held by the test harness standing in for the agent).
set -euo pipefail
cd "$(dirname "$0")/.."

envget() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
kp() { (cd apps/gateway && node --input-type=module -e "import {Keypair} from '@aegis/bindings'; $1" "${@:2}"); }
pubkey() { kp "console.log(Keypair.fromSecret(process.argv[1]).publicKey())" "$1"; }
newsecret() { kp "console.log(Keypair.random().secret())"; }

OWNER_SECRET=$(envget OWNER_SECRET)
CID=$(envget CONTRACT_ID)
USDC_SAC=$(envget USDC_SAC_ADDRESS)
OWNER=$(pubkey "$OWNER_SECRET")
AGENT_1=GAUU26AEOPD2HOKHAU46YNNTFY327BNN5BPWRX2Q65SJFUP2MNGOK3MH
invoke() { stellar contract invoke --id "$CID" --network testnet --source-account "$OWNER_SECRET" -- "$@"; }
view() { stellar contract invoke --id "$CID" --network testnet --source-account "$OWNER_SECRET" --send=no -- "$@"; }

if ! grep -q '^PROVIDER_SECRET=S' .env; then
  printf '\n# Phase 2 D2: sample paid API provider (trustline only)\nPROVIDER_SECRET=%s\n' "$(newsecret)" >> .env
fi
if ! grep -q '^AGENT_2_SECRET=S' .env; then
  printf '# Phase 2 D2: agent-2, the agent the run revokes (its own key)\nAGENT_2_SECRET=%s\n' "$(newsecret)" >> .env
fi
PROVIDER_SECRET=$(envget PROVIDER_SECRET)
PROVIDER=$(pubkey "$PROVIDER_SECRET")
AGENT_2=$(pubkey "$(envget AGENT_2_SECRET)")
echo "provider $PROVIDER"
echo "agent-2  $AGENT_2"

# Both need an account: the provider for its trustline, agent-2 because the
# contract checks the agent's signature against its account (Error(Auth,
# InvalidAction) at simulation otherwise).
for ACC in "$PROVIDER" "$AGENT_2"; do
  if ! curl -sf "https://horizon-testnet.stellar.org/accounts/$ACC" >/dev/null; then
    curl -s "https://friendbot.stellar.org/?addr=$ACC" >/dev/null
  fi
done
# The trustline, through the same SDK the workspace uses.
(cd apps/gateway && node --input-type=module -e "
import {Keypair, Asset, Operation, TransactionBuilder, Horizon} from '@aegis/bindings';
const kp = Keypair.fromSecret(process.argv[1]);
const h = new Horizon.Server('https://horizon-testnet.stellar.org');
const acct = await h.loadAccount(kp.publicKey());
if (acct.balances.some(b => b.asset_code === 'USDC')) { console.log('trustline present'); process.exit(0); }
const tx = new TransactionBuilder(acct, {fee: '1000', networkPassphrase: 'Test SDF Network ; September 2015'})
  .addOperation(Operation.changeTrust({asset: new Asset('USDC','GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5')}))
  .setTimeout(60).build();
tx.sign(kp);
await h.submitTransaction(tx);
console.log('trustline created');
" "$PROVIDER_SECRET")

invoke set_service --service_id aegis-data-api --destination "$PROVIDER"
# Bound, so the API can sell it, but whitelisted for nobody: the off-whitelist refusal.
invoke set_service --service_id aegis-premium-api --destination "$PROVIDER"

POLICY1=$(cat <<JSON
{"version":0,"owner":"$OWNER","agent":"$AGENT_1",
 "allowed_services":["openai-api","anthropic-api","aegis-data-api"],"allowed_asset":"$USDC_SAC",
 "per_intent_cap":"500000000","cumulative_window_cap":"2000000000","window_seconds":86400,
 "approval_threshold":"250000000","status":0}
JSON
)
if ! view get_policy --agent "$AGENT_1" | grep -q aegis-data-api; then
  invoke set_policy --policy "$POLICY1"
fi

POLICY2=$(cat <<JSON
{"version":1,"owner":"$OWNER","agent":"$AGENT_2",
 "allowed_services":["aegis-data-api"],"allowed_asset":"$USDC_SAC",
 "per_intent_cap":"10000000","cumulative_window_cap":"100000000","window_seconds":86400,
 "approval_threshold":"5000000","status":0}
JSON
)
if ! view get_policy --agent "$AGENT_2" >/dev/null 2>&1; then
  invoke register_agent --policy "$POLICY2"
fi
echo "AGENT_2=$AGENT_2"
echo "PAID_API_PAY_TO=$PROVIDER"
