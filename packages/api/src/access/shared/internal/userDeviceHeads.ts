import type {
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { userDeviceStates } from "@tearleads/api-shared/schema";
import { and, inArray, sql } from "drizzle-orm";
import {
  acquireTransactionLock,
  advisoryLockKey,
} from "../../../utils/transactionLocks";

export interface CurrentUserDeviceHead {
  readonly userId: string;
  readonly version: number;
  readonly stateHash: string;
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
  readonly userEncryptionPublicKey: string;
}

export interface StoredUserDeviceStateRef {
  readonly userId: string;
  readonly version: number;
  readonly stateHash: string;
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
  readonly userEncryptionPublicKey: string;
}

const transactionUserDeviceHeads = new WeakMap<
  DatabaseSession,
  Map<string, CurrentUserDeviceHead>
>();

/**
 * Records a user's just-inserted current `user_device_states` head on the
 * owning transaction so subsequent checks in the same transaction reuse it
 * without re-querying `user_device_states`.
 */
export function rememberCurrentUserDeviceHead(
  executor: DatabaseSession,
  head: CurrentUserDeviceHead,
): void {
  let heads = transactionUserDeviceHeads.get(executor);
  if (!heads) {
    heads = new Map();
    transactionUserDeviceHeads.set(executor, heads);
  }
  heads.set(head.userId, head);
}

export function forgetCurrentUserDeviceHead(
  executor: DatabaseSession,
  userId: string,
): void {
  transactionUserDeviceHeads.get(executor)?.delete(userId);
}

/**
 * Acquires shared transaction advisory locks on `user-device-chain:<userId>`
 * in sorted user-id order so concurrent device-chain commits (which take the
 * matching exclusive lock in `lockUserDeviceChain`) cannot advance a user's
 * key epoch between reading the head and committing wraps that target it.
 */
export async function lockUserDeviceChainsShared(
  tx: DatabaseTransaction,
  userIds: readonly string[],
): Promise<void> {
  for (const userId of [...new Set(userIds)].sort()) {
    const digest = new DataView(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`user-device-chain:${userId}`),
      ),
    );
    const keys = [
      digest.getInt32(0, false),
      digest.getInt32(4, false),
    ] as const;
    await acquireTransactionLock(tx, advisoryLockKey(keys), "shared", () =>
      tx.execute(
        sql`select pg_advisory_xact_lock_shared(${keys[0]}, ${keys[1]})`,
      ),
    );
  }
}

/**
 * Loads each user's current `user_device_states` head together with the
 * active key epoch's public key (resolved from the epoch-opening row when
 * the head itself did not open the epoch).
 */
export async function loadCurrentUserDeviceHeads(
  executor: DatabaseSession,
  userIds: readonly string[],
): Promise<Map<string, CurrentUserDeviceHead>> {
  const uniqueUserIds = [...new Set(userIds)];
  const result = new Map<string, CurrentUserDeviceHead>();
  if (uniqueUserIds.length === 0) return result;

  const memo = transactionUserDeviceHeads.get(executor);
  const missingUserIds: string[] = [];
  for (const userId of uniqueUserIds) {
    const cached = memo?.get(userId);
    if (cached) {
      result.set(userId, cached);
    } else {
      missingUserIds.push(userId);
    }
  }
  if (missingUserIds.length === 0) return result;

  const rows = await executor
    .select({
      userId: userDeviceStates.userId,
      version: userDeviceStates.version,
      stateHash: userDeviceStates.stateHash,
      keyEpoch: userDeviceStates.keyEpoch,
      userEncryptionKeyFingerprint:
        userDeviceStates.userEncryptionKeyFingerprint,
      userEncryptionPublicKey: sql<string | null>`coalesce(
        user_device_states.user_encryption_public_key,
        (
          select epoch_row.user_encryption_public_key
          from user_device_states as epoch_row
          where epoch_row.user_id = user_device_states.user_id
            and epoch_row.key_epoch = user_device_states.key_epoch
            and epoch_row.user_encryption_public_key is not null
          limit 1
        )
      )`,
    })
    .from(userDeviceStates)
    .where(
      and(
        inArray(userDeviceStates.userId, missingUserIds),
        sql`${userDeviceStates.version} = (
          select max(head_row.version)
          from user_device_states as head_row
          where head_row.user_id = ${userDeviceStates.userId}
        )`,
      ),
    );

  for (const row of rows) {
    if (!row.userEncryptionPublicKey) continue;
    result.set(row.userId, {
      userId: row.userId,
      version: Number(row.version),
      stateHash: row.stateHash,
      keyEpoch: Number(row.keyEpoch),
      userEncryptionKeyFingerprint: row.userEncryptionKeyFingerprint,
      userEncryptionPublicKey: row.userEncryptionPublicKey,
    });
  }
  return result;
}

export async function loadCurrentUserDeviceHead(
  executor: DatabaseSession,
  userId: string,
): Promise<CurrentUserDeviceHead | null> {
  const heads = await loadCurrentUserDeviceHeads(executor, [userId]);
  return heads.get(userId) ?? null;
}

export function userDeviceStateRefKey(
  userId: string,
  stateHash: string,
): string {
  return `${userId}:${stateHash}`;
}

/**
 * Loads stored `user_device_states` rows matching the requested
 * `(userId, stateHash)` citations, keyed by `${userId}:${stateHash}`.
 */
export async function loadUserDeviceStatesByHash(
  executor: DatabaseSession,
  citations: readonly { readonly userId: string; readonly stateHash: string }[],
): Promise<Map<string, StoredUserDeviceStateRef>> {
  const result = new Map<string, StoredUserDeviceStateRef>();
  if (citations.length === 0) return result;
  const userIds = [...new Set(citations.map((item) => item.userId))];
  const stateHashes = [...new Set(citations.map((item) => item.stateHash))];
  const rows = await executor
    .select({
      userId: userDeviceStates.userId,
      version: userDeviceStates.version,
      stateHash: userDeviceStates.stateHash,
      keyEpoch: userDeviceStates.keyEpoch,
      userEncryptionKeyFingerprint:
        userDeviceStates.userEncryptionKeyFingerprint,
      userEncryptionPublicKey: sql<string | null>`coalesce(
        user_device_states.user_encryption_public_key,
        (
          select epoch_row.user_encryption_public_key
          from user_device_states as epoch_row
          where epoch_row.user_id = user_device_states.user_id
            and epoch_row.key_epoch = user_device_states.key_epoch
            and epoch_row.user_encryption_public_key is not null
          limit 1
        )
      )`,
    })
    .from(userDeviceStates)
    .where(
      and(
        inArray(userDeviceStates.userId, userIds),
        inArray(userDeviceStates.stateHash, stateHashes),
      ),
    );
  for (const row of rows) {
    if (!row.userEncryptionPublicKey) continue;
    result.set(userDeviceStateRefKey(row.userId, row.stateHash), {
      userId: row.userId,
      version: Number(row.version),
      stateHash: row.stateHash,
      keyEpoch: Number(row.keyEpoch),
      userEncryptionKeyFingerprint: row.userEncryptionKeyFingerprint,
      userEncryptionPublicKey: row.userEncryptionPublicKey,
    });
  }
  return result;
}
