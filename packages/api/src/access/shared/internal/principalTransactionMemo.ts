import {
  type DatabaseSession,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  ManagedRecipientPrincipalType,
  PrincipalPolicyAuthorization,
} from "@tearleads/crypto";
import {
  principalStateReferenceKey,
  type StoredPrincipalState,
} from "./principalStateRecords";

/** An organization's immutable group references. */
export interface OrganizationDescriptor {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
  readonly organizationId: string;
}

interface PrincipalTransactionMemo {
  /** Principals whose mutation lock this transaction holds. */
  readonly locked: Set<string>;
  readonly currentStates: Map<string, StoredPrincipalState | null>;
  readonly organizations: Map<string, OrganizationDescriptor>;
  /** Group id to the organization id read with it. */
  readonly groupOrganizations: Map<string, string>;
  /** Policies verified against live `principal_heads` in this transaction. */
  readonly verifiedPolicies: Map<string, PrincipalPolicyAuthorization>;
}

const memos = new WeakMap<DatabaseSession, PrincipalTransactionMemo>();

function getOrCreateTransactionMemo(
  executor: DatabaseSession,
): PrincipalTransactionMemo | undefined {
  if (!isDatabaseTransaction(executor)) return undefined;
  let memo = memos.get(executor);
  if (!memo) {
    memo = {
      locked: new Set(),
      currentStates: new Map(),
      organizations: new Map(),
      groupOrganizations: new Map(),
      verifiedPolicies: new Map(),
    };
    memos.set(executor, memo);
  }
  return memo;
}

function principalKey(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
): string {
  return `${principalType}:${principalId}`;
}

function lockedMemo(
  executor: DatabaseSession,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
): PrincipalTransactionMemo | undefined {
  const memo = memos.get(executor);
  return memo?.locked.has(principalKey(principalType, principalId))
    ? memo
    : undefined;
}

/**
 * Record that this transaction now holds the principal's mutation lock: every
 * writer of a principal's states (and organization purge, for an organization
 * and its groups) takes that lock first, so reads made from here on stay
 * current until this transaction writes them itself. Call only once the lock
 * is granted. The memo is keyed by the transaction object and dies
 * with it; the root executor never records anything.
 */
export function notePrincipalMutationLocked(
  executor: DatabaseSession,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
): void {
  const memo = getOrCreateTransactionMemo(executor);
  if (!memo) return;
  memo.locked.add(principalKey(principalType, principalId));
}

/**
 * The current state this transaction read after taking the principal's lock,
 * a copy per caller; `undefined` when it must be read.
 */
export function memoizedCurrentPrincipalState(
  executor: DatabaseSession,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
): StoredPrincipalState | null | undefined {
  const state = lockedMemo(
    executor,
    principalType,
    principalId,
  )?.currentStates.get(principalKey(principalType, principalId));
  return state === undefined ? undefined : structuredClone(state);
}

/** Keep a current-state read made under the principal's lock. */
export function rememberCurrentPrincipalState(
  executor: DatabaseSession,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  state: StoredPrincipalState | null,
): void {
  lockedMemo(executor, principalType, principalId)?.currentStates.set(
    principalKey(principalType, principalId),
    state === null ? null : structuredClone(state),
  );
}

/**
 * Call when this transaction's insert of a principal's state ran: `inserted`
 * is the row it returned, or null when that version already existed. Only
 * that principal's kept state can be stale; an insert never changes another
 * principal's rows. The returned row becomes the kept state when it directly
 * succeeds the one read under the principal's lock (or is version 1 where
 * none was stored): the lock admits no other writer, so nothing can sit above
 * it. A replay, or an insert with no kept predecessor, is read again.
 */
export function noteInsertedPrincipalState(
  executor: DatabaseSession,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  inserted: StoredPrincipalState | null,
): void {
  const verifiedPolicies = memos.get(executor)?.verifiedPolicies;
  if (verifiedPolicies) {
    for (const [refKey, policy] of verifiedPolicies) {
      if (
        policy.principalType === principalType &&
        policy.principalId === principalId
      ) {
        verifiedPolicies.delete(refKey);
      }
    }
  }
  const states = lockedMemo(
    executor,
    principalType,
    principalId,
  )?.currentStates;
  if (!states) return;
  const key = principalKey(principalType, principalId);
  const previous = states.get(key);
  states.delete(key);
  if (!inserted || previous === undefined) return;
  const succeeds =
    previous === null
      ? inserted.version === 1 && inserted.prevStateHash === null
      : inserted.version === previous.version + 1 &&
        inserted.prevStateHash === previous.stateHash;
  if (succeeds) states.set(key, structuredClone(inserted));
}

export function memoizedOrganizationDescriptor(
  executor: DatabaseSession,
  organizationId: string,
): OrganizationDescriptor | undefined {
  return lockedMemo(
    executor,
    "organization",
    organizationId,
  )?.organizations.get(organizationId);
}

export function memoizedGroupOrganizationDescriptor(
  executor: DatabaseSession,
  groupId: string,
): OrganizationDescriptor | undefined {
  const organizationId = memos.get(executor)?.groupOrganizations.get(groupId);
  return organizationId === undefined
    ? undefined
    : memoizedOrganizationDescriptor(executor, organizationId);
}

/**
 * Keep an organization row (and the group it was found through) read under
 * the organization's lock. Its group references never change; only purge,
 * which takes the same lock, deletes the organization's groups.
 */
export function rememberOrganizationDescriptor(
  executor: DatabaseSession,
  descriptor: OrganizationDescriptor,
  groupId?: string,
): void {
  const memo = lockedMemo(executor, "organization", descriptor.organizationId);
  if (!memo) return;
  memo.organizations.set(descriptor.organizationId, descriptor);
  if (groupId !== undefined) {
    memo.groupOrganizations.set(groupId, descriptor.organizationId);
  }
}

export function rememberTransactionPrincipalPolicies(
  executor: DatabaseSession,
  policies: readonly PrincipalPolicyAuthorization[],
): void {
  const memo = getOrCreateTransactionMemo(executor);
  if (!memo) return;
  for (const policy of policies) {
    memo.verifiedPolicies.set(principalStateReferenceKey(policy), policy);
  }
}

export function memoizedTransactionPrincipalPolicies(
  executor: DatabaseSession,
): readonly PrincipalPolicyAuthorization[] {
  if (!isDatabaseTransaction(executor)) return [];
  const memo = memos.get(executor);
  return memo ? [...memo.verifiedPolicies.values()] : [];
}

/** Call before a transaction deletes organization groups or principal rows. */
export function forgetPrincipalTransactionMemo(
  executor: DatabaseSession,
): void {
  const memo = memos.get(executor);
  if (!memo) return;
  memo.currentStates.clear();
  memo.organizations.clear();
  memo.groupOrganizations.clear();
  memo.verifiedPolicies.clear();
}
