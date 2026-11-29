import {
  type DatabaseSession,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { eq, inArray } from "drizzle-orm";
import {
  requestSignerCache,
  type SignerCache,
  type StoredSigner,
} from "../../../utils/principalHistoryWork";

/** A users-table identity row: its signer columns and its recipient key. */
export interface StoredUserIdentity extends StoredSigner {
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKey: string;
  readonly userId: string;
}

type IdentityMemo = Map<string, Promise<StoredUserIdentity | undefined>>;

const transactionIdentities = new WeakMap<DatabaseSession, IdentityMemo>();

// A user's fingerprints and public keys are never updated and users are never
// deleted, so one transaction needs each identity row once, whichever of its
// columns a reader wants. The memo dies with the transaction, and a
// transaction never reads a request's rows. Root-executor signer reads share
// the authenticated request's cache, or else a cache their caller scopes to
// one request; root-executor identity reads keep nothing.
function transactionIdentityMemo(
  executor: DatabaseSession,
): IdentityMemo | undefined {
  if (!isDatabaseTransaction(executor)) return undefined;
  const existing = transactionIdentities.get(executor);
  if (existing) return existing;
  const memo: IdentityMemo = new Map();
  transactionIdentities.set(executor, memo);
  return memo;
}

async function selectUserIdentities(
  executor: DatabaseSession,
  userIds: readonly string[],
): Promise<Map<string, StoredUserIdentity>> {
  const rows = await executor
    .select({
      encapsulationKeyFingerprint: users.encapsulationKeyFingerprint,
      encapsulationPublicKey: users.encapsulationPublicKey,
      fingerprint: users.fingerprint,
      signingPublicKey: users.signingPublicKey,
      userId: users.id,
    })
    .from(users)
    .where(inArray(users.id, [...userIds]));
  return new Map(rows.map((row) => [row.userId, row]));
}

/**
 * Users' identity rows by id, in one set read; an unregistered id is absent.
 * A transaction reads each row once and selects only the ids it has not
 * read. A miss or a failed read is forgotten: a later statement may insert
 * the user. The root executor reads on every call.
 */
export async function loadUserIdentityRows(
  executor: DatabaseSession,
  userIds: readonly string[],
): Promise<Map<string, StoredUserIdentity>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const memo = transactionIdentityMemo(executor);
  if (!memo) return selectUserIdentities(executor, ids);

  const unread = ids.filter((id) => !memo.has(id));
  if (unread.length > 0) {
    const read = selectUserIdentities(executor, unread);
    for (const id of unread) {
      memo.set(
        id,
        read.then((rows) => rows.get(id)),
      );
    }
  }
  const pending = ids.map((id) => memo.get(id));
  const settled = await Promise.allSettled(pending);
  const identities = new Map<string, StoredUserIdentity>();
  let failure: PromiseRejectedResult | undefined;
  for (const [index, id] of ids.entries()) {
    const result = settled[index];
    if (result?.status === "fulfilled" && result.value) {
      identities.set(id, result.value);
      continue;
    }
    if (memo.get(id) === pending[index]) memo.delete(id);
    if (result?.status === "rejected") failure ??= result;
  }
  if (failure) throw failure.reason;
  return identities;
}

/**
 * Keep the identity row this transaction's own insert returned: no other
 * transaction can change it, and its key columns are never updated.
 */
export function rememberInsertedUserIdentity(
  executor: DatabaseSession,
  identity: StoredUserIdentity,
): void {
  transactionIdentityMemo(executor)?.set(
    identity.userId,
    Promise.resolve(identity),
  );
}

async function selectSigner(
  executor: DatabaseSession,
  userId: string,
): Promise<StoredSigner | undefined> {
  const [user] = await executor
    .select({
      fingerprint: users.fingerprint,
      signingPublicKey: users.signingPublicKey,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user;
}

/**
 * A user's signer row, read once per transaction or request. A miss or a
 * failed read is forgotten: a later statement may insert the user.
 */
export async function loadSignerRow(
  executor: DatabaseSession,
  userId: string,
  callerCache?: SignerCache,
): Promise<StoredSigner | undefined> {
  if (isDatabaseTransaction(executor)) {
    return (await loadUserIdentityRows(executor, [userId])).get(userId);
  }
  const cache = requestSignerCache() ?? callerCache;
  let signer = cache?.get(userId);
  if (!signer) {
    signer = selectSigner(executor, userId);
    cache?.set(userId, signer);
  }
  const forget = () => {
    if (cache?.get(userId) === signer) cache.delete(userId);
  };
  let user: StoredSigner | undefined;
  try {
    user = await signer;
  } catch (error) {
    forget();
    throw error;
  }
  if (!user) forget();
  return user;
}
