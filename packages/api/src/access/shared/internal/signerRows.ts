import {
  type DatabaseSession,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { eq, inArray } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import {
  requestSignerCache,
  type SignerCache,
  type StoredSigner,
} from "../../../utils/principalHistoryWork";

/**
 * A users-table identity row: its signer columns and its recipient key. The
 * public keys are a few kilobytes each, so only a reader that needs them all
 * selects this; a signer check selects its own two columns.
 */
export interface StoredUserIdentity extends StoredSigner {
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKey: string;
  readonly userId: string;
}

type IdentityMemo = Map<string, Promise<StoredUserIdentity | undefined>>;

const transactionIdentities = new WeakMap<DatabaseSession, IdentityMemo>();
const transactionSigners = new WeakMap<DatabaseSession, SignerCache>();
// Kept separate from `IdentityMemo` and `SignerCache` so a 64-byte fingerprint
// check never masquerades as a full identity or signer-public-key row.
const transactionFingerprints = new WeakMap<
  DatabaseSession,
  Map<string, Promise<string | undefined>>
>();

// A user's fingerprints and public keys are never updated and users are never
// deleted, so one transaction needs each row once. It keeps two memos: the
// identity rows it read whole or inserted, which also answer a signer or
// recipient read of the same user, and the two-column signer rows, which
// answer signer reads only and are never taken for an identity row. Both die
// with the transaction, and a transaction never reads a request's rows.
// Root-executor signer reads share the authenticated request's cache, or else
// a cache their caller scopes to one request; root-executor identity reads
// keep nothing.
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

const identityColumns = {
  encapsulationKeyFingerprint: users.encapsulationKeyFingerprint,
  encapsulationPublicKey: users.encapsulationPublicKey,
  fingerprint: users.fingerprint,
  signingPublicKey: users.signingPublicKey,
  userId: users.id,
};

async function selectUserIdentities(
  executor: DatabaseSession,
  userIds: readonly string[],
): Promise<Map<string, StoredUserIdentity>> {
  const rows = await executor
    .select(identityColumns)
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
 * The identity rows this transaction already holds whole, among `userIds`:
 * for a reader of fewer columns, which selects only the rest its own way.
 * Sends no statement, and an identity read still in flight is waited for.
 */
export async function memoizedUserIdentityRows(
  executor: DatabaseSession,
  userIds: readonly string[],
): Promise<Map<string, StoredUserIdentity>> {
  const identities = new Map<string, StoredUserIdentity>();
  const memo = transactionIdentities.get(executor);
  if (!memo) return identities;
  for (const id of new Set(userIds)) {
    // A failed read is its own caller's to report and forget.
    const identity = await memo.get(id)?.catch(() => undefined);
    if (identity) identities.set(id, identity);
  }
  return identities;
}

/**
 * Insert a user, and keep for the transaction the identity row the insert
 * returned: no other transaction can change it, and its key columns are
 * never updated. Null, with nothing kept, when a user already holds the
 * fingerprint. The insert lives here so that only a row the database
 * returned can enter the memo, never keys a caller holds.
 */
export async function insertUserReturningIdentity(
  executor: DatabaseSession,
  values: PgInsertValue<typeof users>,
): Promise<StoredUserIdentity | null> {
  const [identity] = await executor
    .insert(users)
    .values(values)
    .onConflictDoNothing({ target: users.fingerprint })
    .returning(identityColumns);
  if (!identity) return null;
  transactionIdentityMemo(executor)?.set(
    identity.userId,
    Promise.resolve(identity),
  );
  return identity;
}

function signerCacheFor(
  executor: DatabaseSession,
  callerCache: SignerCache | undefined,
): SignerCache | undefined {
  if (!isDatabaseTransaction(executor)) {
    return requestSignerCache() ?? callerCache;
  }
  const existing = transactionSigners.get(executor);
  if (existing) return existing;
  const cache: SignerCache = new Map();
  transactionSigners.set(executor, cache);
  return cache;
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
 * A user's signer row, read once per transaction or request: its two columns
 * only, unless the transaction already holds the user's identity row, which
 * then answers without a statement. A miss or a failed read is forgotten: a
 * later statement may insert the user.
 */
export async function loadSignerRow(
  executor: DatabaseSession,
  userId: string,
  callerCache?: SignerCache,
): Promise<StoredSigner | undefined> {
  const identity = transactionIdentities.get(executor)?.get(userId);
  if (identity) {
    const held = await identity.catch(() => undefined);
    // The same two fields whichever memo answers.
    if (held) {
      return {
        fingerprint: held.fingerprint,
        signingPublicKey: held.signingPublicKey,
      };
    }
  }
  const cache = signerCacheFor(executor, callerCache);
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

/**
 * Read only the user's current `fingerprint` (`64 B`) when the caller does not
 * verify a signature against `signingPublicKey`, reusing any held identity or
 * signer row in the same transaction first.
 */
export async function loadSignerFingerprint(
  executor: DatabaseSession,
  userId: string,
): Promise<string | undefined> {
  const identity = transactionIdentities.get(executor)?.get(userId);
  if (identity) {
    const held = await identity.catch(() => undefined);
    if (held) return held.fingerprint;
  }
  const cachedSigner = signerCacheFor(executor, undefined)?.get(userId);
  if (cachedSigner) {
    const held = await cachedSigner.catch(() => undefined);
    if (held) return held.fingerprint;
  }
  let fpMemo = isDatabaseTransaction(executor)
    ? transactionFingerprints.get(executor)
    : undefined;
  if (isDatabaseTransaction(executor) && !fpMemo) {
    fpMemo = new Map();
    transactionFingerprints.set(executor, fpMemo);
  }
  let pending = fpMemo?.get(userId);
  if (!pending) {
    pending = executor
      .select({ fingerprint: users.fingerprint })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
      .then(([user]) => user?.fingerprint);
    fpMemo?.set(userId, pending);
  }
  try {
    const fingerprint = await pending;
    if (!fingerprint && fpMemo?.get(userId) === pending) fpMemo.delete(userId);
    return fingerprint;
  } catch (error) {
    if (fpMemo?.get(userId) === pending) fpMemo.delete(userId);
    throw error;
  }
}
