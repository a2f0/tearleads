import type {
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  userDeviceStates,
  userDevices,
  users,
} from "@tearleads/api-shared/schema";
import {
  normalizeSignedUserDeviceState,
  type SealedUserKeyring,
  type UnsignedUserDeviceState,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  type UserKeyEnvelope,
  type UserRootIdentity,
  type VerifiedUserDeviceStateBundle,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  forgetCurrentUserDeviceHead,
  rememberCurrentUserDeviceHead,
} from "../../../access/write/userDeviceHeads";
import { booleanExpression } from "../../../utils/postgresSql";
import {
  acquireTransactionLock,
  advisoryLockKey,
  advisoryLockPair,
  userDeviceChainLockName,
} from "../../../utils/transactionLocks";
import { enqueueUserDeviceStateTransparencyLeaf } from "../../transparency/activeLog";

/** The registered root identity a user's device chain is verified against. */
export async function loadUserRootIdentity(
  executor: DatabaseSession,
  userId: string,
): Promise<{
  readonly deletedAt: Date | null;
  readonly identity: UserRootIdentity;
} | null> {
  const [user] = await executor
    .select({
      deletedAt: users.deletedAt,
      encapsulationPublicKey: users.encapsulationPublicKey,
      signingPublicKey: users.signingPublicKey,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user
    ? {
        deletedAt: user.deletedAt,
        identity: {
          userId,
          rootSigningPublicKey: base64ToBytes(user.signingPublicKey),
          rootRecoveryPublicKey: base64ToBytes(user.encapsulationPublicKey),
        },
      }
    : null;
}

async function advisoryXactLock(
  tx: DatabaseTransaction,
  name: string,
): Promise<void> {
  const keys = await advisoryLockPair(name);
  await acquireTransactionLock(tx, advisoryLockKey(keys), "exclusive", () =>
    tx.execute(sql`select pg_advisory_xact_lock(${keys[0]}, ${keys[1]})`),
  );
}

/**
 * Serializes every transaction that claims one of these signing keys, as a
 * root at registration or as a device in a chain. The two claims live in
 * different tables, so no constraint spans them; under this lock each side's
 * read of the other table stays true until it commits. Locks are taken in
 * sorted order, so two claimants of several keys cannot deadlock.
 */
export async function lockSigningKeyClaims(
  tx: DatabaseTransaction,
  fingerprints: readonly string[],
): Promise<void> {
  for (const fingerprint of [...new Set(fingerprints)].sort()) {
    await advisoryXactLock(tx, `signing-key-claim:${fingerprint}`);
  }
}

/** Serializes commits to one user's chain for the rest of the transaction. */
export async function lockUserDeviceChain(
  tx: DatabaseTransaction,
  userId: string,
): Promise<void> {
  await advisoryXactLock(tx, userDeviceChainLockName(userId));
}

function toUnsigned(
  state: UserDeviceStateLink["state"],
): UnsignedUserDeviceState {
  const { signature: _signature, ...unsigned } =
    normalizeSignedUserDeviceState(state);
  return unsigned;
}

/**
 * The chain as stored, in the shape the verifier extends. Every row was
 * verified before it was inserted, which is what lets the stored chain stand
 * in for a verified one here.
 *
 * It is a view for extending the chain, not a complete one: it carries the
 * public keys of active devices only, and no key epoch's public key. The
 * transition rules read fingerprints, and the one key a verifier reads from a
 * chain is an active signer's, so a commit loads a few hundred bytes per
 * state and per retired device however long the chain grows within its caps.
 */
export async function loadUserDeviceChainProgress(
  executor: DatabaseSession,
  userId: string,
): Promise<UserDeviceChainProgress | null> {
  const states = await executor
    .select({
      keyEpoch: userDeviceStates.keyEpoch,
      opensKeyEpoch: booleanExpression(
        sql`${userDeviceStates.userEncryptionPublicKey} is not null`,
      ),
      stateHash: userDeviceStates.stateHash,
      userEncryptionKeyFingerprint:
        userDeviceStates.userEncryptionKeyFingerprint,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, userId))
    .orderBy(asc(userDeviceStates.version));
  const last = states.at(-1);
  if (!last) return null;
  const [headRow] = await executor
    .select({ state: userDeviceStates.state })
    .from(userDeviceStates)
    .where(
      and(
        eq(userDeviceStates.userId, userId),
        eq(userDeviceStates.version, last.version),
      ),
    );
  if (!headRow) return null;
  const head = toUnsigned(headRow.state);
  const activeKey = (column: AnyPgColumn) =>
    sql<string>`case when ${userDevices.removedVersion} is null then ${column} else '' end`;
  const devices = await executor
    .select({
      addedAt: userDevices.addedAt,
      addedVersion: userDevices.addedVersion,
      deviceId: userDevices.deviceId,
      encapsulationKeyFingerprint: userDevices.encapsulationKeyFingerprint,
      encapsulationPublicKey: activeKey(userDevices.encapsulationPublicKey),
      removedVersion: userDevices.removedVersion,
      signingKeyFingerprint: userDevices.signingKeyFingerprint,
      signingPublicKey: activeKey(userDevices.signingPublicKey),
    })
    .from(userDevices)
    .where(eq(userDevices.userId, userId))
    .orderBy(asc(userDevices.addedVersion), asc(userDevices.deviceId));
  return {
    userId,
    rootSigningKeyFingerprint: head.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: head.rootRecoveryKeyFingerprint,
    head,
    stateHashes: states.map((state) => state.stateHash),
    devices,
    keyEpochs: states
      .filter((state) => state.opensKeyEpoch)
      .map((state) => ({
        keyEpoch: state.keyEpoch,
        userEncryptionPublicKey: "",
        userEncryptionKeyFingerprint: state.userEncryptionKeyFingerprint,
        openedVersion: state.version,
      })),
  };
}

/**
 * Appends a verified state: its row, the devices it adds and removes, and the
 * envelopes and keyring, which move from the predecessor to the new head.
 * The caller holds the chain lock and verified `link` against the stored head.
 */
export async function insertUserDeviceState(
  tx: DatabaseTransaction,
  input: {
    readonly link: UserDeviceStateLink;
    readonly verified: VerifiedUserDeviceStateBundle;
  },
): Promise<void> {
  const { keyEnvelopes, progress, sealedUserKeyring } = input.verified;
  const { head, userId } = progress;
  const stateHash = progress.stateHashes.at(-1);
  if (!stateHash) throw new Error("A verified chain has a head hash");
  if (head.version > 1) {
    await tx
      .update(userDeviceStates)
      .set({ keyEnvelopes: null, sealedUserKeyring: null })
      .where(
        and(
          eq(userDeviceStates.userId, userId),
          eq(userDeviceStates.version, head.version - 1),
        ),
      );
  }
  await tx.insert(userDeviceStates).values({
    userId,
    version: head.version,
    stateHash,
    prevStateHash: head.prevStateHash,
    keyEpoch: head.keyEpoch,
    userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
    userEncryptionPublicKey: input.link.userEncryptionPublicKey,
    state: normalizeSignedUserDeviceState(input.link.state),
    keyEnvelopes,
    sealedUserKeyring,
  });
  if (input.link.userEncryptionPublicKey) {
    rememberCurrentUserDeviceHead(tx, {
      userId,
      version: head.version,
      stateHash,
      keyEpoch: head.keyEpoch,
      userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
      userEncryptionPublicKey: input.link.userEncryptionPublicKey,
    });
  } else {
    forgetCurrentUserDeviceHead(tx, userId);
  }
  const added = progress.devices.filter(
    (device) => device.addedVersion === head.version,
  );
  if (added.length > 0) {
    await tx
      .insert(userDevices)
      .values(added.map((device) => ({ ...device, userId })));
  }
  const removed = progress.devices
    .filter((device) => device.removedVersion === head.version)
    .map((device) => device.deviceId);
  if (removed.length > 0) {
    await tx
      .update(userDevices)
      .set({ removedVersion: head.version })
      .where(
        and(
          eq(userDevices.userId, userId),
          inArray(userDevices.deviceId, removed),
          isNull(userDevices.removedVersion),
        ),
      );
  }
  await enqueueUserDeviceStateTransparencyLeaf(tx, {
    deviceStateVersion: head.version,
    keyEpoch: head.keyEpoch,
    prevStateHash: head.prevStateHash,
    stateHash,
    userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
    userId,
  });
}

export interface UserDeviceChainHead {
  readonly stateHash: string;
  readonly userId: string;
  readonly version: number;
}

/**
 * One page of links after `afterVersion`, oldest first, and the head.
 *
 * The head and its page are one statement: the newest state, joined to the
 * states after `afterVersion`. A statement reads one snapshot, so no commit
 * can land between the head and the links served under it, and a reader that
 * already holds the head is answered by that one statement. The devices a
 * page's states add are read after it: their keys never change once added.
 */
export async function loadUserDeviceChainPage(
  executor: DatabaseSession,
  input: {
    readonly afterVersion: number;
    readonly limit: number;
    readonly userId: string;
  },
): Promise<{
  readonly head: UserDeviceChainHead | null;
  readonly links: UserDeviceStateLink[];
}> {
  const newest = executor
    .select({
      stateHash: userDeviceStates.stateHash,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, input.userId))
    .orderBy(desc(userDeviceStates.version))
    .limit(1)
    .as("newest");
  // The page is ordered and limited inside its own subquery, so it stops at
  // the primary key's first `limit` entries however long the chain is.
  const page = executor
    .select({
      state: userDeviceStates.state,
      userEncryptionPublicKey: userDeviceStates.userEncryptionPublicKey,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(
      and(
        eq(userDeviceStates.userId, input.userId),
        gt(userDeviceStates.version, input.afterVersion),
      ),
    )
    .orderBy(asc(userDeviceStates.version))
    .limit(input.limit)
    .as("page");
  const rows = await executor
    .select({
      headStateHash: newest.stateHash,
      headVersion: newest.version,
      state: page.state,
      userEncryptionPublicKey: page.userEncryptionPublicKey,
      version: page.version,
    })
    .from(newest)
    .leftJoinLateral(page, sql`true`)
    .orderBy(asc(page.version));
  const [first] = rows;
  if (!first) return { head: null, links: [] };
  const head = {
    stateHash: first.headStateHash,
    userId: input.userId,
    version: first.headVersion,
  };
  // The head with no state after `afterVersion` is one row of nulls.
  const states = rows.flatMap((row) =>
    row.state === null || row.version === null
      ? []
      : [{ ...row, state: row.state, version: row.version }],
  );
  const lastVersion = states.at(-1)?.version;
  if (lastVersion === undefined) return { head, links: [] };
  const added = await executor
    .select({
      addedVersion: userDevices.addedVersion,
      deviceId: userDevices.deviceId,
      encapsulationPublicKey: userDevices.encapsulationPublicKey,
      signingPublicKey: userDevices.signingPublicKey,
    })
    .from(userDevices)
    .where(
      and(
        eq(userDevices.userId, input.userId),
        gt(userDevices.addedVersion, input.afterVersion),
        lte(userDevices.addedVersion, lastVersion),
      ),
    )
    .orderBy(asc(userDevices.deviceId));
  return {
    head,
    links: states.map((row) => ({
      state: row.state,
      addedDeviceKeys: added
        .filter((device) => device.addedVersion === row.version)
        .map(({ addedVersion: _addedVersion, ...keys }) => keys),
      userEncryptionPublicKey: row.userEncryptionPublicKey,
    })),
  };
}

/** The head's envelopes and keyring, or null for a user with no chain. */
export async function loadUserDeviceKeys(
  executor: DatabaseSession,
  userId: string,
): Promise<{
  readonly head: UserDeviceChainHead;
  readonly keyEnvelopes: UserKeyEnvelope[];
  readonly sealedUserKeyring: SealedUserKeyring | null;
} | null> {
  const [row] = await executor
    .select({
      keyEnvelopes: userDeviceStates.keyEnvelopes,
      sealedUserKeyring: userDeviceStates.sealedUserKeyring,
      stateHash: userDeviceStates.stateHash,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, userId))
    .orderBy(desc(userDeviceStates.version))
    .limit(1);
  if (!row?.keyEnvelopes) return null;
  return {
    head: { stateHash: row.stateHash, userId, version: row.version },
    keyEnvelopes: row.keyEnvelopes,
    sealedUserKeyring: row.sealedUserKeyring,
  };
}

/** Whether any of `fingerprints` is a registered root signing key. */
export async function someRootSigningKey(
  executor: DatabaseSession,
  fingerprints: readonly string[],
): Promise<boolean> {
  if (fingerprints.length === 0) return false;
  const [row] = await executor
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.fingerprint, [...fingerprints]))
    .limit(1);
  return row !== undefined;
}

/** The head exactly as stored, for comparing with a retried commit. */
export async function loadStoredUserDeviceHead(
  executor: DatabaseSession,
  userId: string,
  version: number,
) {
  const [row] = await executor
    .select({
      keyEnvelopes: userDeviceStates.keyEnvelopes,
      sealedUserKeyring: userDeviceStates.sealedUserKeyring,
      state: userDeviceStates.state,
      userEncryptionPublicKey: userDeviceStates.userEncryptionPublicKey,
    })
    .from(userDeviceStates)
    .where(
      and(
        eq(userDeviceStates.userId, userId),
        eq(userDeviceStates.version, version),
      ),
    );
  return row ?? null;
}

/** Whether any of `fingerprints` is a device signing key already registered. */
export async function someDeviceSigningKey(
  executor: DatabaseSession,
  fingerprints: readonly string[],
): Promise<boolean> {
  if (fingerprints.length === 0) return false;
  const [row] = await executor
    .select({ deviceId: userDevices.deviceId })
    .from(userDevices)
    .where(inArray(userDevices.signingKeyFingerprint, [...fingerprints]))
    .limit(1);
  return row !== undefined;
}

export async function userExists(
  executor: DatabaseSession,
  userId: string,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row !== undefined;
}
