/**
 * What the agent checks before it signs.
 *
 * The gateway prepares the call, but the agent's signature is what authorizes the
 * spend on chain, so the agent must not sign whatever it is handed. Every field of
 * the invocation is compared against what the agent asked for, and the intent hash
 * is recomputed locally from the same canonical bytes the gateway hashes.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { toHex } from "@aegis/canonical";

export interface Expected {
  contractId?: string | undefined;
  agentAddress: string;
  intentHashHex: string;
  serviceId: string;
  assetSac?: string | undefined;
  amountStroops: bigint;
}

export class SigningRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningRefusedError";
  }
}

/**
 * Throws `SigningRefusedError` unless `entry` authorizes exactly
 * `authorize(caller, <intent_hash>, <agent>, <service_id>, <asset>, <amount>)`.
 * `caller` is the gateway's account and is not checked: it is not part of the
 * intent, it decides nothing, and the contract checks it.
 */
export function checkEntry(entry: xdr.SorobanAuthorizationEntry, want: Expected): void {
  const fn = entry.rootInvocation().function();
  if (fn.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()) {
    throw new SigningRefusedError("the entry does not authorize a contract call");
  }
  if (entry.rootInvocation().subInvocations().length !== 0) {
    throw new SigningRefusedError("the entry authorizes nested calls; authorize() makes none");
  }
  const call = fn.contractFn();
  const contractId = Address.fromScAddress(call.contractAddress()).toString();
  if (want.contractId && contractId !== want.contractId) {
    throw new SigningRefusedError(`the entry is for contract ${contractId}, expected ${want.contractId}`);
  }
  const name = call.functionName().toString();
  if (name !== "authorize") throw new SigningRefusedError(`the entry authorizes ${name}, not authorize`);
  const args = call.args();
  if (args.length !== 6) throw new SigningRefusedError(`authorize takes 6 arguments, got ${args.length}`);

  const hash = toHex(new Uint8Array(args[1]!.bytes()));
  if (hash !== want.intentHashHex) {
    throw new SigningRefusedError(`intent_hash ${hash} is not the hash of this intent (${want.intentHashHex})`);
  }
  const agent = Address.fromScVal(args[2]!).toString();
  if (agent !== want.agentAddress) throw new SigningRefusedError(`the entry names agent ${agent}, not this agent`);
  const service = scValToNative(args[3]!) as string;
  if (service !== want.serviceId) throw new SigningRefusedError(`the entry names service ${service}, not ${want.serviceId}`);
  const asset = Address.fromScVal(args[4]!).toString();
  if (want.assetSac && asset !== want.assetSac) {
    throw new SigningRefusedError(`the entry names asset ${asset}, not ${want.assetSac}`);
  }
  const amount = BigInt(scValToNative(args[5]!) as bigint);
  if (amount !== want.amountStroops) {
    throw new SigningRefusedError(`the entry is for ${amount} stroops, not ${want.amountStroops}`);
  }
  const creds = entry.credentials();
  if (creds.switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
    throw new SigningRefusedError("the entry is not addressed to an account that signs");
  }
  const who = Address.fromScAddress(creds.address().address()).toString();
  if (who !== want.agentAddress) throw new SigningRefusedError(`the entry is addressed to ${who}, not this agent`);
}
