/**
 * What on the ledger can expire under a running pilot, and when.
 *
 * Soroban storage has a lifetime. The contract extends an entry's lifetime when it
 * WRITES it (~60 days, lib.rs BUMP_AMOUNT), but a read does not persist anything,
 * so an entry that is only read drifts toward expiry:
 *
 *   - Service(id): written once by set_service, read by every authorize and settle
 *   - Policy(agent): written at register/set_policy, read by every authorize
 *   - Window(agent): rewritten by each Approved authorize, idle agents drift
 *   - the contract instance and its wasm code
 *
 * And one thing that expires by design: the treasury's SAC allowance to the
 * contract carries a live_until_ledger. Past it, transfer_from traps and every
 * settle() fails, so no Approved decision gets paid.
 *
 * Extending a lifetime needs no authority (ExtendFootprintTTL is permissionless);
 * renewing the allowance needs the treasury's signature. See scripts/p2-keepalive.ts.
 */
import { Address, rpc, scValToNative, xdr } from "@aegis/bindings";

/** Testnet and mainnet close a ledger about every 5 s. Used for display only. */
export const LEDGER_SECONDS = 5;

export interface LabeledKey {
  label: string;
  key: xdr.LedgerKey;
}

export interface EntryState extends LabeledKey {
  /** Undefined when the entry does not exist (never written, or evicted). */
  liveUntil: number | undefined;
  value: xdr.LedgerEntryData | undefined;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);

export function contractDataKey(
  contractId: string,
  key: xdr.ScVal,
  durability: xdr.ContractDataDurability = xdr.ContractDataDurability.persistent(),
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(contractId).toScAddress(), key, durability }),
  );
}

export const instanceKey = (contractId: string): xdr.LedgerKey =>
  contractDataKey(contractId, xdr.ScVal.scvLedgerKeyContractInstance());

export const policyKey = (contractId: string, agent: string): xdr.LedgerKey =>
  contractDataKey(contractId, xdr.ScVal.scvVec([sym("Policy"), new Address(agent).toScVal()]));

export const windowKey = (contractId: string, agent: string): xdr.LedgerKey =>
  contractDataKey(contractId, xdr.ScVal.scvVec([sym("Window"), new Address(agent).toScVal()]));

export const serviceKey = (contractId: string, serviceId: string): xdr.LedgerKey =>
  contractDataKey(contractId, xdr.ScVal.scvVec([sym("Service"), xdr.ScVal.scvString(serviceId)]));

/** The SAC's allowance entry: temporary storage, `Allowance({from, spender})`. */
export const allowanceKey = (sac: string, from: string, spender: string): xdr.LedgerKey =>
  contractDataKey(
    sac,
    xdr.ScVal.scvVec([
      sym("Allowance"),
      // Map keys sorted, as the host requires: "from" < "spender".
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("from"), val: new Address(from).toScVal() }),
        new xdr.ScMapEntry({ key: sym("spender"), val: new Address(spender).toScVal() }),
      ]),
    ]),
    xdr.ContractDataDurability.temporary(),
  );

export const codeKey = (wasmHash: Buffer): xdr.LedgerKey =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));

/** Read entries in batches; every key comes back, existing or not. */
export async function readEntries(server: rpc.Server, keys: LabeledKey[]): Promise<EntryState[]> {
  const found = new Map<string, rpc.Api.LedgerEntryResult>();
  for (let i = 0; i < keys.length; i += 100) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + 100).map((k) => k.key));
    for (const e of res.entries) found.set(e.key.toXDR("base64"), e);
  }
  return keys.map((k) => {
    const e = found.get(k.key.toXDR("base64"));
    return { ...k, liveUntil: e?.liveUntilLedgerSeq, value: e?.val };
  });
}

/** The wasm hash the contract instance runs, from the instance entry. */
export function wasmHashOf(instance: EntryState): Buffer | undefined {
  const exec = instance.value?.contractData().val().instance().executable();
  return exec && exec.switch().name === "contractExecutableWasm" ? exec.wasmHash() : undefined;
}

export interface AllowanceState {
  /** Stroops still approved; 0 when there is no allowance or it has expired. */
  amount: bigint;
  /** The ledger after which the allowance is void. */
  expirationLedger: number | undefined;
  latestLedger: number;
  /** Approximate days until expiry, negative once expired. */
  daysLeft: number | undefined;
}

export async function readAllowance(
  server: rpc.Server,
  sac: string,
  from: string,
  spender: string,
): Promise<AllowanceState> {
  const latestLedger = (await server.getLatestLedger()).sequence;
  const [e] = await readEntries(server, [{ label: "allowance", key: allowanceKey(sac, from, spender) }]);
  // The SAC stores AllowanceValue { amount, live_until_ledger }.
  const raw = e?.value
    ? (scValToNative(e.value.contractData().val()) as { amount: bigint; live_until_ledger: number })
    : undefined;
  const expirationLedger = raw?.live_until_ledger;
  const live = raw !== undefined && expirationLedger !== undefined && expirationLedger >= latestLedger;
  return {
    amount: live ? BigInt(raw.amount) : 0n,
    expirationLedger,
    latestLedger,
    daysLeft: expirationLedger === undefined ? undefined : ledgersToDays(expirationLedger - latestLedger),
  };
}

export const ledgersToDays = (ledgers: number): number =>
  Math.round(((ledgers * LEDGER_SECONDS) / 86_400) * 10) / 10;
