import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}




/**
 * Execution errors (access control, state machine). Distinct from `ReasonCode` —
 * that one is a *policy verdict*, RECORDED on-chain rather than raised as a panic.
 */
export const Errors = {
  /**
   * init() has not been called, so the contract has no owner and cannot
   * authorize anything. A freshly deployed instance answers every call with
   * this until init() is invoked (the CLI runs only __constructor on deploy).
   */
  1: {message:"NotInitialized"},
  /**
   * init() called on an instance that already has an owner. Ownership is set
   * once and never reassigned.
   */
  2: {message:"AlreadyInitialized"},
  /**
   * An owner-gated entry point was called by somebody else. Covers
   * register_agent, set_policy, revoke_agent, set_operator and resolve.
   */
  3: {message:"NotOwner"},
  /**
   * `caller` is neither the owner nor the configured operator. This is a
   * misconfigured caller key rather than a bad request: the client cannot fix
   * it, so a gateway should treat it as its own fault and alert.
   */
  4: {message:"NotAuthorizedCaller"},
  /**
   * No policy exists for this agent address. register_agent() must run first;
   * an unregistered agent is refused before any policy is evaluated.
   */
  5: {message:"AgentNotRegistered"},
  /**
   * No decision is stored under this decision_id or intent_hash. Also what a
   * reader sees if the persistent entry has been archived and not restored.
   */
  6: {message:"DecisionNotFound"},
  /**
   * resolve() called on a decision that is not in the RequiresApproval state
   */
  7: {message:"NotPendingApproval"},
  /**
   * resolve() is terminal — a second call fails
   */
  8: {message:"AlreadyResolved"},
  /**
   * mark_settled() on a decision already marked settled. This is the on-chain
   * guard against a double payment (SOW §5.2 scenario 7) and it holds even
   * when the executor's own journal has been lost.
   */
  9: {message:"AlreadySettled"},
  /**
   * mark_settled() on a decision whose verdict is not Approved. Settlement is
   * gated on the decision, never on the request that produced it.
   */
  10: {message:"NotApproved"},
  /**
   * amount is zero or negative. The canonical form requires amount > 0, so a
   * well-behaved gateway rejects this before it reaches the contract.
   */
  11: {message:"InvalidAmount"},
  /**
   * mark_settled() on a decision whose agent has been revoked since it was approved.
   * Revocation takes effect immediately (SOW §5.2 scenario 6).
   * Appended at the END so no existing discriminant shifts (§5.1 ABI freeze).
   */
  12: {message:"AgentRevoked"},
  /**
   * settle() was asked to pay an account other than the one the decision is bound to.
   * This is the on-chain refusal that makes a wrong destination impossible rather than
   * merely detectable (Phase 2, D1).
   */
  13: {message:"DestinationMismatch"},
  /**
   * settle() called before the owner configured a treasury with set_treasury().
   */
  14: {message:"TreasuryNotSet"}
}


export interface Policy {
  agent: string;
  /**
 * SAC address of the asset (Phase 1: testnet USDC)
 */
allowed_asset: string;
  allowed_services: Array<string>;
  approval_threshold: i128;
  cumulative_window_cap: i128;
  owner: string;
  per_intent_cap: i128;
  status: AgentStatus;
  version: u32;
  /**
 * TUMBLING window, not rolling — see DECISIONS.md #3
 */
window_seconds: u64;
}

export type DataKey = {tag: "Owner", values: void} | {tag: "Operator", values: void} | {tag: "Policy", values: readonly [string]} | {tag: "Window", values: readonly [string]} | {tag: "Decision", values: readonly [Buffer]} | {tag: "IntentIndex", values: readonly [Buffer]} | {tag: "Service", values: readonly [string]} | {tag: "Treasury", values: void};

export enum Verdict {
  Approved = 0,
  Rejected = 1,
  RequiresApproval = 2,
}


export interface Decision {
  agent: string;
  amount: i128;
  asset: string;
  decision_id: Buffer;
  /**
 * The account this decision may pay, copied from the service binding (`set_service`)
 * when the decision is made, and refreshed when `resolve()` re-judges it. `settle()`
 * pays this account and no other. `None` only when the service had no binding, which
 * always comes with a Rejected verdict.
 */
destination: Option<string>;
  intent_hash: Buffer;
  ledger_seq: u32;
  /**
 * The code recorded at `authorize()` time. Written ONCE and never again, so an
 * approval cannot erase the fact that the decision was ever escalated: after
 * `resolve(approve = true)` `reason_code` reads `Ok` while this still reads
 * `PendingApproval` (SOW §5.2 scenario 5 stays visible in the evidence trail).
 */
original_reason_code: ReasonCode;
  /**
 * The version that PRODUCED this decision. Frozen for life: it is bound into
 * `decision_id` and `memo_hash` (DECISIONS.md #4, SOW §6.3), so moving it would make
 * both un-recomputable from public data.
 */
policy_version: u32;
  /**
 * The CURRENT (final) code. `resolve()` overwrites it.
 */
reason_code: ReasonCode;
  /**
 * whether it went through the human approver path `resolve()` (D4 surfaces escalation)
 */
resolved: boolean;
  /**
 * The policy version that was current when `resolve()` ran, or `None` while the
 * decision has never been resolved.
 * 
 * `resolve(approve = true)` re-judges against the policy current at resolve time
 * while `policy_version` stays frozen, so without this field a re-judgement that
 * still passed was indistinguishable from one that never ran. On the owner-rejection
 * path no re-judgement happens; the field then records the version that was current
 * at the moment of the rejection, which keeps the invariant
 * `resolved == resolved_policy_version.is_some()` checkable by a reader.
 */
resolved_policy_version: Option<u32>;
  service_id: string;
  settled: boolean;
  verdict: Verdict;
}

/**
 * Reason behind a verdict. Every failure path in SOW §5.2 maps to exactly one code.
 */
export enum ReasonCode {
  Ok = 0,
  CapExceeded = 1,
  ServiceNotAllowed = 2,
  AssetMismatch = 3,
  AgentRevoked = 4,
  WindowCapExceeded = 5,
  PendingApproval = 6,
  OwnerRejected = 7,
  DestinationNotBound = 8,
}

export enum AgentStatus {
  Active = 0,
  Revoked = 1,
}


/**
 * Spend state for one window. Reset LAZILY when a new epoch starts —
 * no history is kept, so storage stays bounded.
 */
export interface WindowState {
  spent: i128;
  window_start: u64;
}





export interface Client {
  /**
   * Construct and simulate a init transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  init: ({owner}: {owner: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a settle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pay an Approved decision, from the treasury to the decision's bound destination,
   * and mark it settled, in ONE invocation (Phase 2, D1).
   * 
   * The money moves through the SAC allowance the treasury granted this contract, so
   * the account that submits this call holds no spending power at all: it cannot pick
   * the amount, the asset or the payee, and it cannot pay the same decision twice.
   * That is why the call is permissionless. A settlement worker, the owner or a stranger
   * can trigger it, and every one of them gets exactly the payment the policy approved.
   * 
   * `destination` is not an input to the payment. It is the caller's statement of where
   * it believes the money goes, and the call is refused with `DestinationMismatch`
   * unless it equals the bound account. A compromised worker that tries to redirect a
   * settlement therefore leaves a failed invocation on the ledger instead of a payment.
   * 
   * Settling and paying are atomic: if the transfer traps (allowance too low, treasury
   * short of funds, missing trustline) the `settled` flag is rolled
   */
  settle: ({decision_id, destination}: {decision_id: Buffer, destination: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Decision>>>

  /**
   * Construct and simulate a resolve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Human approver path. **owner-only** and **terminal** (§6.3).
   */
  resolve: ({decision_id, approve}: {decision_id: Buffer, approve: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Decision>>>

  /**
   * Construct and simulate a authorize transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Evaluate an intent against the active policy version and STORE the decision on-chain.
   * 
   * **Idempotent on `intent_hash`**: calling again returns the original decision, creates
   * no new decision and raises no error (SOW §5.2 scenario 7 + §6.3). The "single-use"
   * property lives at SETTLEMENT, guarded by the `settled` flag — see DECISIONS.md #1.
   * 
   * `caller` must be the owner or the configured operator and must sign; `agent` must
   * sign independently. `caller` is NOT part of `canonical_intent`, so it never enters
   * `intent_hash`, `decision_id` or `memo_hash`.
   */
  authorize: ({caller, intent_hash, agent, service_id, asset, amount}: {caller: string, intent_hash: Buffer, agent: string, service_id: string, asset: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Decision>>>

  /**
   * Construct and simulate a memo_hash transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `sha256(intent_hash || policy_version_be || decision_id)` computed ON CHAIN.
   * The verifier compares this against the transaction's real MEMO_HASH.
   */
  memo_hash: ({decision_id}: {decision_id: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Buffer>>>

  /**
   * Construct and simulate a get_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_policy: ({agent}: {agent: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Policy>>>

  /**
   * Construct and simulate a get_window transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * EFFECTIVE window state (tumbling reset already applied).
   */
  get_window: ({agent}: {agent: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<WindowState>>>

  /**
   * Construct and simulate a set_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bump the version. Existing decisions keep their own `policy_version` (§6.3).
   */
  set_policy: ({policy}: {policy: Policy}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a get_service transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The destination bound to `service_id`, or `None` if the owner never bound one.
   */
  get_service: ({service_id}: {service_id: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a set_service transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bind `service_id` to the one account a settlement for it may pay (Phase 2, D1).
   * 
   * Contract-wide rather than per policy: the destination is a property of the service,
   * not of the agent spending on it. Rebinding is allowed and takes effect for decisions
   * made (or re-judged by `resolve()`) after it; a decision already bound keeps the
   * account it was approved for.
   */
  set_service: ({service_id, destination}: {service_id: string, destination: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_decision transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_decision: ({decision_id}: {decision_id: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Decision>>>

  /**
   * Construct and simulate a get_treasury transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_treasury: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a revoke_agent transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  revoke_agent: ({agent}: {agent: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_operator transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_operator: ({operator}: {operator: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_treasury transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The account `settle()` pays from. It must have granted this contract a SAC allowance
   * (`approve(treasury, contract, amount, expiration_ledger)`) on the policy asset; the
   * allowance is the ceiling on what the contract can ever move, and the treasury key is
   * never needed at settlement time.
   */
  set_treasury: ({treasury}: {treasury: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a register_agent transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  register_agent: ({policy}: {policy: Policy}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u32>>>

  /**
   * Construct and simulate a decision_by_intent transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  decision_by_intent: ({intent_hash}: {intent_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Decision>>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy(null, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAAAAAAAAAAAEaW5pdAAAAAEAAAAAAAAABW93bmVyAAAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAABABQYXkgYW4gQXBwcm92ZWQgZGVjaXNpb24sIGZyb20gdGhlIHRyZWFzdXJ5IHRvIHRoZSBkZWNpc2lvbidzIGJvdW5kIGRlc3RpbmF0aW9uLAphbmQgbWFyayBpdCBzZXR0bGVkLCBpbiBPTkUgaW52b2NhdGlvbiAoUGhhc2UgMiwgRDEpLgoKVGhlIG1vbmV5IG1vdmVzIHRocm91Z2ggdGhlIFNBQyBhbGxvd2FuY2UgdGhlIHRyZWFzdXJ5IGdyYW50ZWQgdGhpcyBjb250cmFjdCwgc28KdGhlIGFjY291bnQgdGhhdCBzdWJtaXRzIHRoaXMgY2FsbCBob2xkcyBubyBzcGVuZGluZyBwb3dlciBhdCBhbGw6IGl0IGNhbm5vdCBwaWNrCnRoZSBhbW91bnQsIHRoZSBhc3NldCBvciB0aGUgcGF5ZWUsIGFuZCBpdCBjYW5ub3QgcGF5IHRoZSBzYW1lIGRlY2lzaW9uIHR3aWNlLgpUaGF0IGlzIHdoeSB0aGUgY2FsbCBpcyBwZXJtaXNzaW9ubGVzcy4gQSBzZXR0bGVtZW50IHdvcmtlciwgdGhlIG93bmVyIG9yIGEgc3RyYW5nZXIKY2FuIHRyaWdnZXIgaXQsIGFuZCBldmVyeSBvbmUgb2YgdGhlbSBnZXRzIGV4YWN0bHkgdGhlIHBheW1lbnQgdGhlIHBvbGljeSBhcHByb3ZlZC4KCmBkZXN0aW5hdGlvbmAgaXMgbm90IGFuIGlucHV0IHRvIHRoZSBwYXltZW50LiBJdCBpcyB0aGUgY2FsbGVyJ3Mgc3RhdGVtZW50IG9mIHdoZXJlCml0IGJlbGlldmVzIHRoZSBtb25leSBnb2VzLCBhbmQgdGhlIGNhbGwgaXMgcmVmdXNlZCB3aXRoIGBEZXN0aW5hdGlvbk1pc21hdGNoYAp1bmxlc3MgaXQgZXF1YWxzIHRoZSBib3VuZCBhY2NvdW50LiBBIGNvbXByb21pc2VkIHdvcmtlciB0aGF0IHRyaWVzIHRvIHJlZGlyZWN0IGEKc2V0dGxlbWVudCB0aGVyZWZvcmUgbGVhdmVzIGEgZmFpbGVkIGludm9jYXRpb24gb24gdGhlIGxlZGdlciBpbnN0ZWFkIG9mIGEgcGF5bWVudC4KClNldHRsaW5nIGFuZCBwYXlpbmcgYXJlIGF0b21pYzogaWYgdGhlIHRyYW5zZmVyIHRyYXBzIChhbGxvd2FuY2UgdG9vIGxvdywgdHJlYXN1cnkKc2hvcnQgb2YgZnVuZHMsIG1pc3NpbmcgdHJ1c3RsaW5lKSB0aGUgYHNldHRsZWRgIGZsYWcgaXMgcm9sbGVkAAAABnNldHRsZQAAAAAAAgAAAAAAAAALZGVjaXNpb25faWQAAAAD7gAAACAAAAAAAAAAC2Rlc3RpbmF0aW9uAAAAABMAAAABAAAD6QAAB9AAAAAIRGVjaXNpb24AAAAD",
        "AAAAAAAAAD1IdW1hbiBhcHByb3ZlciBwYXRoLiAqKm93bmVyLW9ubHkqKiBhbmQgKip0ZXJtaW5hbCoqICjCpzYuMykuAAAAAAAAB3Jlc29sdmUAAAAAAgAAAAAAAAALZGVjaXNpb25faWQAAAAD7gAAACAAAAAAAAAAB2FwcHJvdmUAAAAAAQAAAAEAAAPpAAAH0AAAAAhEZWNpc2lvbgAAAAM=",
        "AAAAAAAAAilFdmFsdWF0ZSBhbiBpbnRlbnQgYWdhaW5zdCB0aGUgYWN0aXZlIHBvbGljeSB2ZXJzaW9uIGFuZCBTVE9SRSB0aGUgZGVjaXNpb24gb24tY2hhaW4uCgoqKklkZW1wb3RlbnQgb24gYGludGVudF9oYXNoYCoqOiBjYWxsaW5nIGFnYWluIHJldHVybnMgdGhlIG9yaWdpbmFsIGRlY2lzaW9uLCBjcmVhdGVzCm5vIG5ldyBkZWNpc2lvbiBhbmQgcmFpc2VzIG5vIGVycm9yIChTT1cgwqc1LjIgc2NlbmFyaW8gNyArIMKnNi4zKS4gVGhlICJzaW5nbGUtdXNlIgpwcm9wZXJ0eSBsaXZlcyBhdCBTRVRUTEVNRU5ULCBndWFyZGVkIGJ5IHRoZSBgc2V0dGxlZGAgZmxhZyDigJQgc2VlIERFQ0lTSU9OUy5tZCAjMS4KCmBjYWxsZXJgIG11c3QgYmUgdGhlIG93bmVyIG9yIHRoZSBjb25maWd1cmVkIG9wZXJhdG9yIGFuZCBtdXN0IHNpZ247IGBhZ2VudGAgbXVzdApzaWduIGluZGVwZW5kZW50bHkuIGBjYWxsZXJgIGlzIE5PVCBwYXJ0IG9mIGBjYW5vbmljYWxfaW50ZW50YCwgc28gaXQgbmV2ZXIgZW50ZXJzCmBpbnRlbnRfaGFzaGAsIGBkZWNpc2lvbl9pZGAgb3IgYG1lbW9faGFzaGAuAAAAAAAACWF1dGhvcml6ZQAAAAAAAAYAAAAAAAAABmNhbGxlcgAAAAAAEwAAAAAAAAALaW50ZW50X2hhc2gAAAAD7gAAACAAAAAAAAAABWFnZW50AAAAAAAAEwAAAAAAAAAKc2VydmljZV9pZAAAAAAAEAAAAAAAAAAFYXNzZXQAAAAAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAABAAAD6QAAB9AAAAAIRGVjaXNpb24AAAAD",
        "AAAAAAAAAJFgc2hhMjU2KGludGVudF9oYXNoIHx8IHBvbGljeV92ZXJzaW9uX2JlIHx8IGRlY2lzaW9uX2lkKWAgY29tcHV0ZWQgT04gQ0hBSU4uClRoZSB2ZXJpZmllciBjb21wYXJlcyB0aGlzIGFnYWluc3QgdGhlIHRyYW5zYWN0aW9uJ3MgcmVhbCBNRU1PX0hBU0guAAAAAAAACW1lbW9faGFzaAAAAAAAAAEAAAAAAAAAC2RlY2lzaW9uX2lkAAAAA+4AAAAgAAAAAQAAA+kAAAPuAAAAIAAAAAM=",
        "AAAAAAAAAAAAAAAKZ2V0X3BvbGljeQAAAAAAAQAAAAAAAAAFYWdlbnQAAAAAAAATAAAAAQAAA+kAAAfQAAAABlBvbGljeQAAAAAAAw==",
        "AAAAAAAAADhFRkZFQ1RJVkUgd2luZG93IHN0YXRlICh0dW1ibGluZyByZXNldCBhbHJlYWR5IGFwcGxpZWQpLgAAAApnZXRfd2luZG93AAAAAAABAAAAAAAAAAVhZ2VudAAAAAAAABMAAAABAAAD6QAAB9AAAAALV2luZG93U3RhdGUAAAAAAw==",
        "AAAAAAAAAE1CdW1wIHRoZSB2ZXJzaW9uLiBFeGlzdGluZyBkZWNpc2lvbnMga2VlcCB0aGVpciBvd24gYHBvbGljeV92ZXJzaW9uYCAowqc2LjMpLgAAAAAAAApzZXRfcG9saWN5AAAAAAABAAAAAAAAAAZwb2xpY3kAAAAAB9AAAAAGUG9saWN5AAAAAAABAAAD6QAAAAQAAAAD",
        "AAAAAAAAAE5UaGUgZGVzdGluYXRpb24gYm91bmQgdG8gYHNlcnZpY2VfaWRgLCBvciBgTm9uZWAgaWYgdGhlIG93bmVyIG5ldmVyIGJvdW5kIG9uZS4AAAAAAAtnZXRfc2VydmljZQAAAAABAAAAAAAAAApzZXJ2aWNlX2lkAAAAAAAQAAAAAQAAA+gAAAAT",
        "AAAAAAAAAWZCaW5kIGBzZXJ2aWNlX2lkYCB0byB0aGUgb25lIGFjY291bnQgYSBzZXR0bGVtZW50IGZvciBpdCBtYXkgcGF5IChQaGFzZSAyLCBEMSkuCgpDb250cmFjdC13aWRlIHJhdGhlciB0aGFuIHBlciBwb2xpY3k6IHRoZSBkZXN0aW5hdGlvbiBpcyBhIHByb3BlcnR5IG9mIHRoZSBzZXJ2aWNlLApub3Qgb2YgdGhlIGFnZW50IHNwZW5kaW5nIG9uIGl0LiBSZWJpbmRpbmcgaXMgYWxsb3dlZCBhbmQgdGFrZXMgZWZmZWN0IGZvciBkZWNpc2lvbnMKbWFkZSAob3IgcmUtanVkZ2VkIGJ5IGByZXNvbHZlKClgKSBhZnRlciBpdDsgYSBkZWNpc2lvbiBhbHJlYWR5IGJvdW5kIGtlZXBzIHRoZQphY2NvdW50IGl0IHdhcyBhcHByb3ZlZCBmb3IuAAAAAAALc2V0X3NlcnZpY2UAAAAAAgAAAAAAAAAKc2VydmljZV9pZAAAAAAAEAAAAAAAAAALZGVzdGluYXRpb24AAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAAMZ2V0X2RlY2lzaW9uAAAAAQAAAAAAAAALZGVjaXNpb25faWQAAAAD7gAAACAAAAABAAAD6QAAB9AAAAAIRGVjaXNpb24AAAAD",
        "AAAAAAAAAAAAAAAMZ2V0X3RyZWFzdXJ5AAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAAAAAAAMcmV2b2tlX2FnZW50AAAAAQAAAAAAAAAFYWdlbnQAAAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAMc2V0X29wZXJhdG9yAAAAAQAAAAAAAAAIb3BlcmF0b3IAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAR5UaGUgYWNjb3VudCBgc2V0dGxlKClgIHBheXMgZnJvbS4gSXQgbXVzdCBoYXZlIGdyYW50ZWQgdGhpcyBjb250cmFjdCBhIFNBQyBhbGxvd2FuY2UKKGBhcHByb3ZlKHRyZWFzdXJ5LCBjb250cmFjdCwgYW1vdW50LCBleHBpcmF0aW9uX2xlZGdlcilgKSBvbiB0aGUgcG9saWN5IGFzc2V0OyB0aGUKYWxsb3dhbmNlIGlzIHRoZSBjZWlsaW5nIG9uIHdoYXQgdGhlIGNvbnRyYWN0IGNhbiBldmVyIG1vdmUsIGFuZCB0aGUgdHJlYXN1cnkga2V5IGlzCm5ldmVyIG5lZWRlZCBhdCBzZXR0bGVtZW50IHRpbWUuAAAAAAAMc2V0X3RyZWFzdXJ5AAAAAQAAAAAAAAAIdHJlYXN1cnkAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAOcmVnaXN0ZXJfYWdlbnQAAAAAAAEAAAAAAAAABnBvbGljeQAAAAAH0AAAAAZQb2xpY3kAAAAAAAEAAAPpAAAABAAAAAM=",
        "AAAAAAAAAAAAAAASZGVjaXNpb25fYnlfaW50ZW50AAAAAAABAAAAAAAAAAtpbnRlbnRfaGFzaAAAAAPuAAAAIAAAAAEAAAPpAAAH0AAAAAhEZWNpc2lvbgAAAAM=",
        "AAAABAAAAKFFeGVjdXRpb24gZXJyb3JzIChhY2Nlc3MgY29udHJvbCwgc3RhdGUgbWFjaGluZSkuIERpc3RpbmN0IGZyb20gYFJlYXNvbkNvZGVgIOKAlAp0aGF0IG9uZSBpcyBhICpwb2xpY3kgdmVyZGljdCosIFJFQ09SREVEIG9uLWNoYWluIHJhdGhlciB0aGFuIHJhaXNlZCBhcyBhIHBhbmljLgAAAAAAAAAAAAAFRXJyb3IAAAAAAAAOAAAA1WluaXQoKSBoYXMgbm90IGJlZW4gY2FsbGVkLCBzbyB0aGUgY29udHJhY3QgaGFzIG5vIG93bmVyIGFuZCBjYW5ub3QKYXV0aG9yaXplIGFueXRoaW5nLiBBIGZyZXNobHkgZGVwbG95ZWQgaW5zdGFuY2UgYW5zd2VycyBldmVyeSBjYWxsIHdpdGgKdGhpcyB1bnRpbCBpbml0KCkgaXMgaW52b2tlZCAodGhlIENMSSBydW5zIG9ubHkgX19jb25zdHJ1Y3RvciBvbiBkZXBsb3kpLgAAAAAAAA5Ob3RJbml0aWFsaXplZAAAAAAAAQAAAGNpbml0KCkgY2FsbGVkIG9uIGFuIGluc3RhbmNlIHRoYXQgYWxyZWFkeSBoYXMgYW4gb3duZXIuIE93bmVyc2hpcCBpcyBzZXQKb25jZSBhbmQgbmV2ZXIgcmVhc3NpZ25lZC4AAAAAEkFscmVhZHlJbml0aWFsaXplZAAAAAAAAgAAAIJBbiBvd25lci1nYXRlZCBlbnRyeSBwb2ludCB3YXMgY2FsbGVkIGJ5IHNvbWVib2R5IGVsc2UuIENvdmVycwpyZWdpc3Rlcl9hZ2VudCwgc2V0X3BvbGljeSwgcmV2b2tlX2FnZW50LCBzZXRfb3BlcmF0b3IgYW5kIHJlc29sdmUuAAAAAAAITm90T3duZXIAAAADAAAAy2BjYWxsZXJgIGlzIG5laXRoZXIgdGhlIG93bmVyIG5vciB0aGUgY29uZmlndXJlZCBvcGVyYXRvci4gVGhpcyBpcyBhCm1pc2NvbmZpZ3VyZWQgY2FsbGVyIGtleSByYXRoZXIgdGhhbiBhIGJhZCByZXF1ZXN0OiB0aGUgY2xpZW50IGNhbm5vdCBmaXgKaXQsIHNvIGEgZ2F0ZXdheSBzaG91bGQgdHJlYXQgaXQgYXMgaXRzIG93biBmYXVsdCBhbmQgYWxlcnQuAAAAABNOb3RBdXRob3JpemVkQ2FsbGVyAAAAAAQAAACKTm8gcG9saWN5IGV4aXN0cyBmb3IgdGhpcyBhZ2VudCBhZGRyZXNzLiByZWdpc3Rlcl9hZ2VudCgpIG11c3QgcnVuIGZpcnN0OwphbiB1bnJlZ2lzdGVyZWQgYWdlbnQgaXMgcmVmdXNlZCBiZWZvcmUgYW55IHBvbGljeSBpcyBldmFsdWF0ZWQuAAAAAAASQWdlbnROb3RSZWdpc3RlcmVkAAAAAAAFAAAAkE5vIGRlY2lzaW9uIGlzIHN0b3JlZCB1bmRlciB0aGlzIGRlY2lzaW9uX2lkIG9yIGludGVudF9oYXNoLiBBbHNvIHdoYXQgYQpyZWFkZXIgc2VlcyBpZiB0aGUgcGVyc2lzdGVudCBlbnRyeSBoYXMgYmVlbiBhcmNoaXZlZCBhbmQgbm90IHJlc3RvcmVkLgAAABBEZWNpc2lvbk5vdEZvdW5kAAAABgAAAEhyZXNvbHZlKCkgY2FsbGVkIG9uIGEgZGVjaXNpb24gdGhhdCBpcyBub3QgaW4gdGhlIFJlcXVpcmVzQXBwcm92YWwgc3RhdGUAAAASTm90UGVuZGluZ0FwcHJvdmFsAAAAAAAHAAAALXJlc29sdmUoKSBpcyB0ZXJtaW5hbCDigJQgYSBzZWNvbmQgY2FsbCBmYWlscwAAAAAAAA9BbHJlYWR5UmVzb2x2ZWQAAAAACAAAAMBtYXJrX3NldHRsZWQoKSBvbiBhIGRlY2lzaW9uIGFscmVhZHkgbWFya2VkIHNldHRsZWQuIFRoaXMgaXMgdGhlIG9uLWNoYWluCmd1YXJkIGFnYWluc3QgYSBkb3VibGUgcGF5bWVudCAoU09XIMKnNS4yIHNjZW5hcmlvIDcpIGFuZCBpdCBob2xkcyBldmVuCndoZW4gdGhlIGV4ZWN1dG9yJ3Mgb3duIGpvdXJuYWwgaGFzIGJlZW4gbG9zdC4AAAAOQWxyZWFkeVNldHRsZWQAAAAAAAkAAACHbWFya19zZXR0bGVkKCkgb24gYSBkZWNpc2lvbiB3aG9zZSB2ZXJkaWN0IGlzIG5vdCBBcHByb3ZlZC4gU2V0dGxlbWVudCBpcwpnYXRlZCBvbiB0aGUgZGVjaXNpb24sIG5ldmVyIG9uIHRoZSByZXF1ZXN0IHRoYXQgcHJvZHVjZWQgaXQuAAAAAAtOb3RBcHByb3ZlZAAAAAAKAAAAimFtb3VudCBpcyB6ZXJvIG9yIG5lZ2F0aXZlLiBUaGUgY2Fub25pY2FsIGZvcm0gcmVxdWlyZXMgYW1vdW50ID4gMCwgc28gYQp3ZWxsLWJlaGF2ZWQgZ2F0ZXdheSByZWplY3RzIHRoaXMgYmVmb3JlIGl0IHJlYWNoZXMgdGhlIGNvbnRyYWN0LgAAAAAADUludmFsaWRBbW91bnQAAAAAAAALAAAA121hcmtfc2V0dGxlZCgpIG9uIGEgZGVjaXNpb24gd2hvc2UgYWdlbnQgaGFzIGJlZW4gcmV2b2tlZCBzaW5jZSBpdCB3YXMgYXBwcm92ZWQuClJldm9jYXRpb24gdGFrZXMgZWZmZWN0IGltbWVkaWF0ZWx5IChTT1cgwqc1LjIgc2NlbmFyaW8gNikuCkFwcGVuZGVkIGF0IHRoZSBFTkQgc28gbm8gZXhpc3RpbmcgZGlzY3JpbWluYW50IHNoaWZ0cyAowqc1LjEgQUJJIGZyZWV6ZSkuAAAAAAxBZ2VudFJldm9rZWQAAAAMAAAAxXNldHRsZSgpIHdhcyBhc2tlZCB0byBwYXkgYW4gYWNjb3VudCBvdGhlciB0aGFuIHRoZSBvbmUgdGhlIGRlY2lzaW9uIGlzIGJvdW5kIHRvLgpUaGlzIGlzIHRoZSBvbi1jaGFpbiByZWZ1c2FsIHRoYXQgbWFrZXMgYSB3cm9uZyBkZXN0aW5hdGlvbiBpbXBvc3NpYmxlIHJhdGhlciB0aGFuCm1lcmVseSBkZXRlY3RhYmxlIChQaGFzZSAyLCBEMSkuAAAAAAAAE0Rlc3RpbmF0aW9uTWlzbWF0Y2gAAAAADQAAAEtzZXR0bGUoKSBjYWxsZWQgYmVmb3JlIHRoZSBvd25lciBjb25maWd1cmVkIGEgdHJlYXN1cnkgd2l0aCBzZXRfdHJlYXN1cnkoKS4AAAAADlRyZWFzdXJ5Tm90U2V0AAAAAAAO",
        "AAAAAQAAAAAAAAAAAAAABlBvbGljeQAAAAAACgAAAAAAAAAFYWdlbnQAAAAAAAATAAAAMFNBQyBhZGRyZXNzIG9mIHRoZSBhc3NldCAoUGhhc2UgMTogdGVzdG5ldCBVU0RDKQAAAA1hbGxvd2VkX2Fzc2V0AAAAAAAAEwAAAAAAAAAQYWxsb3dlZF9zZXJ2aWNlcwAAA+oAAAAQAAAAAAAAABJhcHByb3ZhbF90aHJlc2hvbGQAAAAAAAsAAAAAAAAAFWN1bXVsYXRpdmVfd2luZG93X2NhcAAAAAAAAAsAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAOcGVyX2ludGVudF9jYXAAAAAAAAsAAAAAAAAABnN0YXR1cwAAAAAH0AAAAAtBZ2VudFN0YXR1cwAAAAAAAAAAB3ZlcnNpb24AAAAABAAAADRUVU1CTElORyB3aW5kb3csIG5vdCByb2xsaW5nIOKAlCBzZWUgREVDSVNJT05TLm1kICMzAAAADndpbmRvd19zZWNvbmRzAAAAAAAG",
        "AAAAAgAAAAAAAAAAAAAAB0RhdGFLZXkAAAAACAAAAAAAAAAAAAAABU93bmVyAAAAAAAAAAAAAAAAAAAIT3BlcmF0b3IAAAABAAAAAAAAAAZQb2xpY3kAAAAAAAEAAAATAAAAAQAAAAAAAAAGV2luZG93AAAAAAABAAAAEwAAAAEAAAAAAAAACERlY2lzaW9uAAAAAQAAA+4AAAAgAAAAAQAAAEJpbnRlbnRfaGFzaCAtPiBkZWNpc2lvbl9pZC4gVGhlIGJhc2lzIG9mIGlkZW1wb3RlbmN5IChzY2VuYXJpbyA3KS4AAAAAAAtJbnRlbnRJbmRleAAAAAABAAAD7gAAACAAAAABAAAARnNlcnZpY2VfaWQgLT4gZGVzdGluYXRpb24gYWNjb3VudC4gT3duZXItc2V0LCBjb250cmFjdC13aWRlIChQaGFzZSAyKS4AAAAAAAdTZXJ2aWNlAAAAAAEAAAAQAAAAAAAAAFVUaGUgYWNjb3VudCBgc2V0dGxlKClgIHBheXMgZnJvbSwgdGhyb3VnaCB0aGUgU0FDIGFsbG93YW5jZSBpdCBncmFudGVkIHRoaXMgY29udHJhY3QuAAAAAAAACFRyZWFzdXJ5",
        "AAAAAwAAAAAAAAAAAAAAB1ZlcmRpY3QAAAAAAwAAAIhUaGUgaW50ZW50IHBhc3NlZCBldmVyeSBydWxlIGluIHRoZSBhY3RpdmUgcG9saWN5LiBTZXR0bGVtZW50IG1heSBwcm9jZWVkCm9uY2UgdGhlIGV4ZWN1dG9yIHJlLXJlYWRzIHRoaXMgZGVjaXNpb24gYW5kIG1hcmtzIGl0IHNldHRsZWQuAAAACEFwcHJvdmVkAAAAAAAAAL1UaGUgaW50ZW50IGJyb2tlIGEgcnVsZSwgb3IgdGhlIG93bmVyIGRlY2xpbmVkIGl0LiBUaGlzIGlzIGEgc3VjY2Vzc2Z1bApnb3Zlcm5hbmNlIG91dGNvbWUgcmVjb3JkZWQgcGVybWFuZW50bHkgb24tY2hhaW4sIG5vdCBhIGZhaWxlZCBjYWxsIOKAlApyZWFkIGByZWFzb25fY29kZWAgZm9yIHdoaWNoIHJ1bGUgZGVjaWRlZCBpdC4AAAAAAAAIUmVqZWN0ZWQAAAABAAAApUFib3ZlIGBhcHByb3ZhbF90aHJlc2hvbGRgIGJ1dCB3aXRoaW4gYHBlcl9pbnRlbnRfY2FwYDogdGhlIHBvbGljeSBkZWZlcnMKdG8gYSBodW1hbi4gTm90aGluZyBpcyBzcGVudCBhZ2FpbnN0IHRoZSB3aW5kb3cgdW50aWwgdGhlIG93bmVyIGFwcHJvdmVzCnRocm91Z2ggcmVzb2x2ZSgpLgAAAAAAABBSZXF1aXJlc0FwcHJvdmFsAAAAAg==",
        "AAAAAQAAAAAAAAAAAAAACERlY2lzaW9uAAAADwAAAAAAAAAFYWdlbnQAAAAAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAABWFzc2V0AAAAAAAAEwAAAAAAAAALZGVjaXNpb25faWQAAAAD7gAAACAAAAEeVGhlIGFjY291bnQgdGhpcyBkZWNpc2lvbiBtYXkgcGF5LCBjb3BpZWQgZnJvbSB0aGUgc2VydmljZSBiaW5kaW5nIChgc2V0X3NlcnZpY2VgKQp3aGVuIHRoZSBkZWNpc2lvbiBpcyBtYWRlLCBhbmQgcmVmcmVzaGVkIHdoZW4gYHJlc29sdmUoKWAgcmUtanVkZ2VzIGl0LiBgc2V0dGxlKClgCnBheXMgdGhpcyBhY2NvdW50IGFuZCBubyBvdGhlci4gYE5vbmVgIG9ubHkgd2hlbiB0aGUgc2VydmljZSBoYWQgbm8gYmluZGluZywgd2hpY2gKYWx3YXlzIGNvbWVzIHdpdGggYSBSZWplY3RlZCB2ZXJkaWN0LgAAAAAAC2Rlc3RpbmF0aW9uAAAAA+gAAAATAAAAAAAAAAtpbnRlbnRfaGFzaAAAAAPuAAAAIAAAAAAAAAAKbGVkZ2VyX3NlcQAAAAAABAAAAS9UaGUgY29kZSByZWNvcmRlZCBhdCBgYXV0aG9yaXplKClgIHRpbWUuIFdyaXR0ZW4gT05DRSBhbmQgbmV2ZXIgYWdhaW4sIHNvIGFuCmFwcHJvdmFsIGNhbm5vdCBlcmFzZSB0aGUgZmFjdCB0aGF0IHRoZSBkZWNpc2lvbiB3YXMgZXZlciBlc2NhbGF0ZWQ6IGFmdGVyCmByZXNvbHZlKGFwcHJvdmUgPSB0cnVlKWAgYHJlYXNvbl9jb2RlYCByZWFkcyBgT2tgIHdoaWxlIHRoaXMgc3RpbGwgcmVhZHMKYFBlbmRpbmdBcHByb3ZhbGAgKFNPVyDCpzUuMiBzY2VuYXJpbyA1IHN0YXlzIHZpc2libGUgaW4gdGhlIGV2aWRlbmNlIHRyYWlsKS4AAAAAFG9yaWdpbmFsX3JlYXNvbl9jb2RlAAAH0AAAAApSZWFzb25Db2RlAAAAAADFVGhlIHZlcnNpb24gdGhhdCBQUk9EVUNFRCB0aGlzIGRlY2lzaW9uLiBGcm96ZW4gZm9yIGxpZmU6IGl0IGlzIGJvdW5kIGludG8KYGRlY2lzaW9uX2lkYCBhbmQgYG1lbW9faGFzaGAgKERFQ0lTSU9OUy5tZCAjNCwgU09XIMKnNi4zKSwgc28gbW92aW5nIGl0IHdvdWxkIG1ha2UKYm90aCB1bi1yZWNvbXB1dGFibGUgZnJvbSBwdWJsaWMgZGF0YS4AAAAAAAAOcG9saWN5X3ZlcnNpb24AAAAAAAQAAAA0VGhlIENVUlJFTlQgKGZpbmFsKSBjb2RlLiBgcmVzb2x2ZSgpYCBvdmVyd3JpdGVzIGl0LgAAAAtyZWFzb25fY29kZQAAAAfQAAAAClJlYXNvbkNvZGUAAAAAAFR3aGV0aGVyIGl0IHdlbnQgdGhyb3VnaCB0aGUgaHVtYW4gYXBwcm92ZXIgcGF0aCBgcmVzb2x2ZSgpYCAoRDQgc3VyZmFjZXMgZXNjYWxhdGlvbikAAAAIcmVzb2x2ZWQAAAABAAACNFRoZSBwb2xpY3kgdmVyc2lvbiB0aGF0IHdhcyBjdXJyZW50IHdoZW4gYHJlc29sdmUoKWAgcmFuLCBvciBgTm9uZWAgd2hpbGUgdGhlCmRlY2lzaW9uIGhhcyBuZXZlciBiZWVuIHJlc29sdmVkLgoKYHJlc29sdmUoYXBwcm92ZSA9IHRydWUpYCByZS1qdWRnZXMgYWdhaW5zdCB0aGUgcG9saWN5IGN1cnJlbnQgYXQgcmVzb2x2ZSB0aW1lCndoaWxlIGBwb2xpY3lfdmVyc2lvbmAgc3RheXMgZnJvemVuLCBzbyB3aXRob3V0IHRoaXMgZmllbGQgYSByZS1qdWRnZW1lbnQgdGhhdApzdGlsbCBwYXNzZWQgd2FzIGluZGlzdGluZ3Vpc2hhYmxlIGZyb20gb25lIHRoYXQgbmV2ZXIgcmFuLiBPbiB0aGUgb3duZXItcmVqZWN0aW9uCnBhdGggbm8gcmUtanVkZ2VtZW50IGhhcHBlbnM7IHRoZSBmaWVsZCB0aGVuIHJlY29yZHMgdGhlIHZlcnNpb24gdGhhdCB3YXMgY3VycmVudAphdCB0aGUgbW9tZW50IG9mIHRoZSByZWplY3Rpb24sIHdoaWNoIGtlZXBzIHRoZSBpbnZhcmlhbnQKYHJlc29sdmVkID09IHJlc29sdmVkX3BvbGljeV92ZXJzaW9uLmlzX3NvbWUoKWAgY2hlY2thYmxlIGJ5IGEgcmVhZGVyLgAAABdyZXNvbHZlZF9wb2xpY3lfdmVyc2lvbgAAAAPoAAAABAAAAAAAAAAKc2VydmljZV9pZAAAAAAAEAAAAAAAAAAHc2V0dGxlZAAAAAABAAAAAAAAAAd2ZXJkaWN0AAAAB9AAAAAHVmVyZGljdAA=",
        "AAAAAwAAAFJSZWFzb24gYmVoaW5kIGEgdmVyZGljdC4gRXZlcnkgZmFpbHVyZSBwYXRoIGluIFNPVyDCpzUuMiBtYXBzIHRvIGV4YWN0bHkgb25lIGNvZGUuAAAAAAAAAAAAClJlYXNvbkNvZGUAAAAAAAkAAAAUc2NlbmFyaW8gMSDigJQgdmFsaWQAAAACT2sAAAAAAAAAAAAlc2NlbmFyaW8gMiDigJQgZXhjZWVkcyBwZXJfaW50ZW50X2NhcAAAAAAAAAtDYXBFeGNlZWRlZAAAAAABAAAALnNjZW5hcmlvIDMg4oCUIHNlcnZpY2UgaXMgbm90IG9uIHRoZSB3aGl0ZWxpc3QAAAAAABFTZXJ2aWNlTm90QWxsb3dlZAAAAAAAAAIAAAAyc2NlbmFyaW8gNCDigJQgYXNzZXQgZGlmZmVycyBmcm9tIHRoZSBwb2xpY3kgYXNzZXQAAAAAAA1Bc3NldE1pc21hdGNoAAAAAAAAAwAAACVzY2VuYXJpbyA2IOKAlCBhZ2VudCBoYXMgYmVlbiByZXZva2VkAAAAAAAADEFnZW50UmV2b2tlZAAAAAQAAAA8ZXhjZWVkcyBjdW11bGF0aXZlX3dpbmRvd19jYXAgKGFkdmVyc2FyaWFsOiB3aW5kb3cgYm91bmRhcnkpAAAAEVdpbmRvd0NhcEV4Y2VlZGVkAAAAAAAABQAAAEBzY2VuYXJpbyA1IOKAlCBhYm92ZSB0aHJlc2hvbGQsIGJlbG93IGNhcCDihpIgd2FpdCBmb3IgdGhlIG93bmVyAAAAD1BlbmRpbmdBcHByb3ZhbAAAAAAGAAAAH293bmVyIHJlamVjdGVkIGl0IHZpYSByZXNvbHZlKCkAAAAADU93bmVyUmVqZWN0ZWQAAAAAAAAHAAABKFRoZSBzZXJ2aWNlIGlzIHdoaXRlbGlzdGVkIGZvciB0aGlzIGFnZW50IGJ1dCB0aGUgb3duZXIgaGFzIGJvdW5kIG5vIGRlc3RpbmF0aW9uCmFjY291bnQgdG8gaXQgd2l0aCBgc2V0X3NlcnZpY2VgLCBzbyBhbiBhcHByb3ZhbCB3b3VsZCBoYXZlIG5vd2hlcmUgaXQgaXMgYWxsb3dlZCB0bwpwYXkuIFJlZnVzZWQgYXQgYXV0aG9yaXplKCkgcmF0aGVyIHRoYW4gbGVmdCB0byBmYWlsIGF0IHNldHRsZSgpLgpQaGFzZSAyLCBhcHBlbmRlZCBhdCB0aGUgRU5EIHNvIG5vIGV4aXN0aW5nIGRpc2NyaW1pbmFudCBzaGlmdHMuAAAAE0Rlc3RpbmF0aW9uTm90Qm91bmQAAAAACA==",
        "AAAAAwAAAAAAAAAAAAAAC0FnZW50U3RhdHVzAAAAAAIAAAAmVGhlIGFnZW50IG1heSBzcGVuZCB3aXRoaW4gaXRzIHBvbGljeS4AAAAAAAZBY3RpdmUAAAAAAAAAAAC1VGhlIGFnZW50IGlzIHJlZnVzZWQgYXQgYXV0aG9yaXplKCksIGFuZCBhbnkgZGVjaXNpb24gaXQgYWxyZWFkeSBob2xkcyBpcwpyZWZ1c2VkIGF0IHJlc29sdmUoKSBhbmQgbWFya19zZXR0bGVkKCkgdG9vIOKAlCByZXZvY2F0aW9uIHRha2VzIGVmZmVjdAppbW1lZGlhdGVseSAoU09XIMKnNS4yIHNjZW5hcmlvIDYpLgAAAAAAAAdSZXZva2VkAAAAAAE=",
        "AAAAAQAAAHJTcGVuZCBzdGF0ZSBmb3Igb25lIHdpbmRvdy4gUmVzZXQgTEFaSUxZIHdoZW4gYSBuZXcgZXBvY2ggc3RhcnRzIOKAlApubyBoaXN0b3J5IGlzIGtlcHQsIHNvIHN0b3JhZ2Ugc3RheXMgYm91bmRlZC4AAAAAAAAAAAALV2luZG93U3RhdGUAAAAAAgAAAAAAAAAFc3BlbnQAAAAAAAALAAAAAAAAAAx3aW5kb3dfc3RhcnQAAAAG",
        "AAAABQAAALdFbWl0dGVkIHdoZW4gYHNldHRsZSgpYCBtb3ZlcyB0aGUgbW9uZXkuIENhcnJpZXMgdGhlIG1lbW8gY29tbWl0bWVudCBzbyB0aGUgYmluZGluZwpiZXR3ZWVuIHBheW1lbnQgYW5kIGRlY2lzaW9uIGlzIHJlYWRhYmxlIGZyb20gY29udHJhY3QgZXZlbnRzIGFzIHdlbGwgYXMgZnJvbSB0aGUKdHJhbnNhY3Rpb24gbWVtby4AAAAAAAAAAAxTZXR0bGVkRXZlbnQAAAABAAAADXNldHRsZWRfZXZlbnQAAAAAAAAGAAAAAAAAAAVhZ2VudAAAAAAAABMAAAABAAAAAAAAAAtkZWNpc2lvbl9pZAAAAAPuAAAAIAAAAAEAAAAAAAAAC2Rlc3RpbmF0aW9uAAAAABMAAAAAAAAAAAAAAAVhc3NldAAAAAAAABMAAAAAAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAAAltZW1vX2hhc2gAAAAAAAPuAAAAIAAAAAAAAAAC",
        "AAAABQAAAHBFbWl0dGVkIGV2ZXJ5IHRpbWUgYGF1dGhvcml6ZSgpYCBwcm9kdWNlcyBhIG5ldyBkZWNpc2lvbi4KTGV0cyByZXZpZXdlcnMgaW5kZXggYnkgYWdlbnQgd2l0aG91dCByZWFkaW5nIHN0b3JhZ2UuAAAAAAAAAA1EZWNpc2lvbkV2ZW50AAAAAAAAAQAAAA5kZWNpc2lvbl9ldmVudAAAAAAAAgAAAAAAAAAFYWdlbnQAAAAAAAATAAAAAQAAAAAAAAAIZGVjaXNpb24AAAfQAAAACERlY2lzaW9uAAAAAAAAAAI=",
        "AAAABQAAAEdFbWl0dGVkIHdoZW4gdGhlIG93bmVyIHJlc29sdmVzIGEgZGVjaXNpb24gc2l0dGluZyBpbiBSZXF1aXJlc0FwcHJvdmFsLgAAAAAAAAAADVJlc29sdmVkRXZlbnQAAAAAAAABAAAADnJlc29sdmVkX2V2ZW50AAAAAAACAAAAAAAAAAVhZ2VudAAAAAAAABMAAAABAAAAAAAAAAhkZWNpc2lvbgAAB9AAAAAIRGVjaXNpb24AAAAAAAAAAg==",
        "AAAABQAAAEtFbWl0dGVkIHdoZW4gdGhlIG93bmVyIGJpbmRzIG9yIHJlYmluZHMgYSBzZXJ2aWNlIHRvIGEgZGVzdGluYXRpb24gYWNjb3VudC4AAAAAAAAAABFTZXJ2aWNlQm91bmRFdmVudAAAAAAAAAEAAAATc2VydmljZV9ib3VuZF9ldmVudAAAAAACAAAAAAAAAApzZXJ2aWNlX2lkAAAAAAAQAAAAAQAAAAAAAAALZGVzdGluYXRpb24AAAAAEwAAAAAAAAAC" ]),
      options
    )
  }
  public readonly fromJSON = {
    init: this.txFromJSON<Result<void>>,
        settle: this.txFromJSON<Result<Decision>>,
        resolve: this.txFromJSON<Result<Decision>>,
        authorize: this.txFromJSON<Result<Decision>>,
        memo_hash: this.txFromJSON<Result<Buffer>>,
        get_policy: this.txFromJSON<Result<Policy>>,
        get_window: this.txFromJSON<Result<WindowState>>,
        set_policy: this.txFromJSON<Result<u32>>,
        get_service: this.txFromJSON<Option<string>>,
        set_service: this.txFromJSON<Result<void>>,
        get_decision: this.txFromJSON<Result<Decision>>,
        get_treasury: this.txFromJSON<Option<string>>,
        revoke_agent: this.txFromJSON<Result<void>>,
        set_operator: this.txFromJSON<Result<void>>,
        set_treasury: this.txFromJSON<Result<void>>,
        register_agent: this.txFromJSON<Result<u32>>,
        decision_by_intent: this.txFromJSON<Result<Decision>>
  }
}