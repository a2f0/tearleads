import type {
  AccessManifestCheckpoint,
  PrincipalPolicyCheckpoint,
} from "@tearleads/crypto";
import { KeyingVerificationError } from "@tearleads/crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import { principalPolicyCheckpoints } from "../../sqlite/schema";
import { accessManifestCheckpoints } from "../../sqlite/schema/keyingCheckpointSchema";
import {
  SQLITE_BOUND_VARIABLE_BUDGET,
  sqliteInsertBatchSize,
  sqliteRowsPerStatement,
} from "../../sqlite/sqliteBindBudget";
import type {
  ClientSQLiteDatabase,
  ClientSQLiteTransactionScope,
} from "../../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../../sqlite/sqliteUpsert";
import { writePrincipalPolicyCheckpointRowsInTransaction } from "./principalPolicyOrganizationPersistence";

/** Ownership alone is not a pin; a half-written pin is always refused. */
export function storedPrincipalPolicyPin(
  row:
    | {
        readonly version: number | null;
        readonly stateHash: string | null;
      }
    | undefined,
): Pick<PrincipalPolicyCheckpoint, "version" | "stateHash"> | null {
  if (!row) return null;
  if (row.version === null && row.stateHash === null) return null;
  if (row.version === null || row.stateHash === null)
    throw new KeyingVerificationError(
      "invalid_shape",
      "principal policy checkpoint is malformed",
    );
  return { version: row.version, stateHash: row.stateHash };
}

type CheckpointHandle = ClientSQLiteDatabase | ClientSQLiteTransactionScope;

type AccessManifestCheckpointIdentity = Pick<
  AccessManifestCheckpoint,
  "objectKind" | "organizationId" | "objectId"
>;

type PrincipalPolicyCheckpointIdentity = Pick<
  PrincipalPolicyCheckpoint,
  "principalType" | "principalId"
>;

/** One key format per checkpoint identity, shared by every batch validator. */
export function accessManifestObjectKey(
  identity: AccessManifestCheckpointIdentity,
): string {
  return JSON.stringify([
    identity.objectKind,
    identity.organizationId,
    identity.objectId,
  ]);
}

export function principalPolicyKey(
  identity: PrincipalPolicyCheckpointIdentity,
): string {
  return JSON.stringify([identity.principalType, identity.principalId]);
}

export async function loadAccessManifestCheckpointRow(
  handle: CheckpointHandle,
  identity: AccessManifestCheckpointIdentity,
): Promise<Pick<AccessManifestCheckpoint, "epoch" | "manifestHash"> | null> {
  const rows = await handle
    .select({
      epoch: accessManifestCheckpoints.epoch,
      manifestHash: accessManifestCheckpoints.manifestHash,
    })
    .from(accessManifestCheckpoints)
    .where(
      and(
        eq(accessManifestCheckpoints.objectKind, identity.objectKind),
        eq(accessManifestCheckpoints.organizationId, identity.organizationId),
        eq(accessManifestCheckpoints.objectId, identity.objectId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function loadPrincipalPolicyCheckpointRow(
  handle: CheckpointHandle,
  identity: PrincipalPolicyCheckpointIdentity,
): Promise<Pick<PrincipalPolicyCheckpoint, "version" | "stateHash"> | null> {
  const rows = await handle
    .select({
      version: principalPolicyCheckpoints.version,
      stateHash: principalPolicyCheckpoints.stateHash,
    })
    .from(principalPolicyCheckpoints)
    .where(
      and(
        eq(principalPolicyCheckpoints.principalType, identity.principalType),
        eq(principalPolicyCheckpoints.principalId, identity.principalId),
      ),
    )
    .limit(1);
  return rows[0] ? storedPrincipalPolicyPin(rows[0]) : null;
}

// An access lookup binds its kind and organization once; a policy lookup its type.
const ACCESS_LOOKUP_BATCH_SIZE = sqliteRowsPerStatement(1, 2);
const POLICY_LOOKUP_BATCH_SIZE = sqliteRowsPerStatement(1, 1);
const ACCESS_WRITE_BATCH_SIZE = sqliteInsertBatchSize(
  accessManifestCheckpoints,
);

/** Splits `values` into consecutive slices of at most `size`. */
function checkpointBatches<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size)
    result.push(values.slice(index, index + size));
  return result;
}

/** Distinct ids per group key, in first-seen order. */
function groupIds<T>(
  items: readonly T[],
  group: (item: T) => string,
  id: (item: T) => string,
): Map<string, { readonly first: T; readonly ids: string[] }> {
  const groups = new Map<string, { first: T; ids: string[] }>();
  for (const item of items) {
    const entry = groups.get(group(item)) ?? { first: item, ids: [] };
    if (!entry.ids.includes(id(item))) entry.ids.push(id(item));
    groups.set(group(item), entry);
  }
  return groups;
}

/**
 * Every stored access checkpoint row for `identities`, keyed by
 * `accessManifestObjectKey`: one read per object kind and organization.
 */
export async function loadAccessManifestCheckpointRows(
  handle: CheckpointHandle,
  identities: readonly AccessManifestCheckpointIdentity[],
): Promise<
  Map<string, Pick<AccessManifestCheckpoint, "epoch" | "manifestHash">>
> {
  const stored = new Map<
    string,
    Pick<AccessManifestCheckpoint, "epoch" | "manifestHash">
  >();
  const groups = groupIds(
    identities,
    (identity) =>
      JSON.stringify([identity.objectKind, identity.organizationId]),
    (identity) => identity.objectId,
  );
  for (const { first, ids } of groups.values())
    for (const batch of checkpointBatches(ids, ACCESS_LOOKUP_BATCH_SIZE)) {
      const rows = await handle
        .select({
          objectId: accessManifestCheckpoints.objectId,
          epoch: accessManifestCheckpoints.epoch,
          manifestHash: accessManifestCheckpoints.manifestHash,
        })
        .from(accessManifestCheckpoints)
        .where(
          and(
            eq(accessManifestCheckpoints.objectKind, first.objectKind),
            eq(accessManifestCheckpoints.organizationId, first.organizationId),
            inArray(accessManifestCheckpoints.objectId, batch),
          ),
        );
      for (const { objectId, ...row } of rows)
        stored.set(accessManifestObjectKey({ ...first, objectId }), row);
    }
  return stored;
}

/** A stored row before its pin is interpreted; ownership-only rows included. */
type PrincipalPolicyCheckpointRow = PrincipalPolicyCheckpointIdentity & {
  readonly version: number | null;
  readonly stateHash: string | null;
  /** The row's owner, read only for a load that asked for it. */
  readonly organizationId?: string;
};

/** The pin columns every load reads, with the owner for a writer's load. */
const pinColumns = (withOwner: boolean) => ({
  version: principalPolicyCheckpoints.version,
  stateHash: principalPolicyCheckpoints.stateHash,
  ...(withOwner
    ? { organizationId: principalPolicyCheckpoints.organizationId }
    : {}),
});

/** Uninterpreted rows keyed by `principalPolicyKey`. */
type PrincipalPolicyCheckpointRows = ReadonlyMap<
  string,
  PrincipalPolicyCheckpointRow
>;

/**
 * Load without interpreting pins, so callers retain ordered guard failures.
 * Every principal type is read in one statement, each type an `IN` over the
 * primary key, while one bind per type and per id fits the budget; a larger
 * set falls back to batched statements per type. `withOwner` also reads each
 * row's owner, for the one caller that decides a write from the rows.
 */
export async function loadPrincipalPolicyCheckpointRows(
  handle: CheckpointHandle,
  identities: readonly PrincipalPolicyCheckpointIdentity[],
  withOwner = false,
): Promise<Map<string, PrincipalPolicyCheckpointRow>> {
  const stored = new Map<string, PrincipalPolicyCheckpointRow>();
  const groups = groupIds(
    identities,
    (identity) => identity.principalType,
    (identity) => identity.principalId,
  );
  let binds = 0;
  for (const { ids } of groups.values()) binds += 1 + ids.length;
  if (groups.size > 1 && binds <= SQLITE_BOUND_VARIABLE_BUDGET) {
    const rows = await handle
      .select({
        principalType: principalPolicyCheckpoints.principalType,
        principalId: principalPolicyCheckpoints.principalId,
        ...pinColumns(withOwner),
      })
      .from(principalPolicyCheckpoints)
      .where(
        or(
          ...[...groups.values()].map(({ first, ids }) =>
            and(
              eq(principalPolicyCheckpoints.principalType, first.principalType),
              inArray(principalPolicyCheckpoints.principalId, ids),
            ),
          ),
        ),
      );
    for (const { principalType, ...row } of rows) {
      const group = groups.get(principalType);
      if (!group) continue;
      const checkpoint = { principalType: group.first.principalType, ...row };
      stored.set(principalPolicyKey(checkpoint), checkpoint);
    }
    return stored;
  }
  for (const { first, ids } of groups.values())
    for (const batch of checkpointBatches(ids, POLICY_LOOKUP_BATCH_SIZE)) {
      const rows = await handle
        .select({
          principalId: principalPolicyCheckpoints.principalId,
          ...pinColumns(withOwner),
        })
        .from(principalPolicyCheckpoints)
        .where(
          and(
            eq(principalPolicyCheckpoints.principalType, first.principalType),
            inArray(principalPolicyCheckpoints.principalId, batch),
          ),
        );
      for (const row of rows) {
        const checkpoint = { principalType: first.principalType, ...row };
        stored.set(principalPolicyKey(checkpoint), checkpoint);
      }
    }
  return stored;
}

/**
 * One load's rows with the identities it read. A principal without a row has
 * no stored pin only if the load asked for it, so the keys travel with the
 * rows and a reader can tell "not stored" from "never loaded".
 */
export interface LoadedPrincipalPolicyCheckpoints {
  readonly rows: PrincipalPolicyCheckpointRows;
  /** `principalPolicyKey` of every identity the load read. */
  readonly loadedKeys: ReadonlySet<string>;
}

/** `loadPrincipalPolicyCheckpointRows` with the identity set it covers. */
export async function loadPrincipalPolicyCheckpointSet(
  handle: CheckpointHandle,
  identities: readonly PrincipalPolicyCheckpointIdentity[],
  withOwner = false,
): Promise<LoadedPrincipalPolicyCheckpoints> {
  return {
    rows: await loadPrincipalPolicyCheckpointRows(
      handle,
      identities,
      withOwner,
    ),
    loadedKeys: new Set(identities.map(principalPolicyKey)),
  };
}

/**
 * The pins `loaded` holds for `identities`, omitting ownership-only rows.
 * Rows of other principals are not interpreted, so a caller sharing one load
 * between validators fails on a malformed pin only where its own load would.
 * An identity the load did not read is refused before any pin is
 * interpreted: treating it as unpinned would skip its rollback and fork
 * checks.
 */
export function storedPrincipalPolicyCheckpoints(
  loaded: LoadedPrincipalPolicyCheckpoints,
  identities: readonly PrincipalPolicyCheckpointIdentity[],
): Map<string, PrincipalPolicyCheckpoint> {
  for (const identity of identities)
    if (!loaded.loadedKeys.has(principalPolicyKey(identity)))
      throw new Error(
        `Principal policy checkpoint of ${identity.principalType} ${identity.principalId} was not loaded`,
      );
  const stored = new Map<string, PrincipalPolicyCheckpoint>();
  for (const identity of identities) {
    const key = principalPolicyKey(identity);
    const row = loaded.rows.get(key);
    if (!row || stored.has(key)) continue;
    const pin = storedPrincipalPolicyPin(row);
    if (pin) stored.set(key, { ...row, ...pin });
  }
  return stored;
}

/** Stored pins for `identities`, omitting ownership-only rows. */
export async function loadStoredPrincipalPolicyCheckpoints(
  handle: CheckpointHandle,
  identities: readonly PrincipalPolicyCheckpointIdentity[],
): Promise<Map<string, PrincipalPolicyCheckpoint>> {
  return storedPrincipalPolicyCheckpoints(
    await loadPrincipalPolicyCheckpointSet(handle, identities),
    identities,
  );
}

/**
 * A loaded checkpoint row merged back with the identity it was looked up by —
 * the full checkpoint shape every comparison consumes.
 */
export async function loadStoredAccessManifestCheckpoint(
  handle: CheckpointHandle,
  checkpoint: AccessManifestCheckpoint,
): Promise<AccessManifestCheckpoint | null> {
  const row = await loadAccessManifestCheckpointRow(handle, checkpoint);
  return row ? { ...checkpoint, ...row } : null;
}

export async function loadStoredPrincipalPolicyCheckpoint(
  handle: CheckpointHandle,
  identity: PrincipalPolicyCheckpointIdentity,
): Promise<PrincipalPolicyCheckpoint | null> {
  const row = await loadPrincipalPolicyCheckpointRow(handle, identity);
  return row
    ? {
        principalType: identity.principalType,
        principalId: identity.principalId,
        ...row,
      }
    : null;
}

export async function upsertAccessManifestCheckpointInTransaction(
  tx: ClientSQLiteTransactionScope,
  checkpoint: AccessManifestCheckpoint,
  updatedAt: string,
): Promise<void> {
  const row = { ...checkpoint, updatedAt };
  await tx
    .insert(accessManifestCheckpoints)
    .values(row)
    .onConflictDoUpdate({
      target: [
        accessManifestCheckpoints.objectKind,
        accessManifestCheckpoints.organizationId,
        accessManifestCheckpoints.objectId,
      ],
      set: row,
    })
    .run();
}

/**
 * Pins one checkpoint and records its owner in the same row; a principal
 * already owned by another organization is refused.
 */
export async function upsertPrincipalPolicyCheckpointInTransaction(
  tx: ClientSQLiteTransactionScope,
  checkpoint: PrincipalPolicyCheckpoint,
  updatedAt: string,
  organizationId?: string | undefined,
): Promise<void> {
  await writePrincipalPolicyCheckpointRowsInTransaction(
    tx,
    [checkpoint],
    updatedAt,
    organizationId,
  );
}

/**
 * Upserts every checkpoint in multi-row statements; a repeated identity keeps
 * its last checkpoint, as sequential upserts would.
 */
export async function upsertAccessManifestCheckpointsInTransaction(
  tx: ClientSQLiteTransactionScope,
  checkpoints: readonly AccessManifestCheckpoint[],
  updatedAt: string,
): Promise<void> {
  const rows = new Map(
    checkpoints.map((checkpoint) => [
      accessManifestObjectKey(checkpoint),
      {
        objectKind: checkpoint.objectKind,
        organizationId: checkpoint.organizationId,
        objectId: checkpoint.objectId,
        epoch: checkpoint.epoch,
        manifestHash: checkpoint.manifestHash,
        updatedAt,
      },
    ]),
  );
  for (const batch of checkpointBatches(
    [...rows.values()],
    ACCESS_WRITE_BATCH_SIZE,
  ))
    await tx
      .insert(accessManifestCheckpoints)
      .values(batch)
      .onConflictDoUpdate({
        target: [
          accessManifestCheckpoints.objectKind,
          accessManifestCheckpoints.organizationId,
          accessManifestCheckpoints.objectId,
        ],
        set: {
          epoch: excludedValue(accessManifestCheckpoints.epoch),
          manifestHash: excludedValue(accessManifestCheckpoints.manifestHash),
          updatedAt: excludedValue(accessManifestCheckpoints.updatedAt),
        },
      })
      .run();
}

/**
 * Records every checkpoint's cache ownership with its pin, failing on the
 * first conflict in order as `upsertPrincipalPolicyCheckpointInTransaction`
 * would, in multi-row statements; a repeated identity keeps its last
 * checkpoint. `stored` is the rows this transaction loaded with their owners,
 * with no write since: a checkpoint the stored row already holds is not
 * written again.
 */
export async function upsertPrincipalPolicyCheckpointsInTransaction(
  tx: ClientSQLiteTransactionScope,
  checkpoints: readonly PrincipalPolicyCheckpoint[],
  updatedAt: string,
  organizationId?: string | undefined,
  stored?: LoadedPrincipalPolicyCheckpoints | undefined,
): Promise<void> {
  await writePrincipalPolicyCheckpointRowsInTransaction(
    tx,
    checkpoints,
    updatedAt,
    organizationId,
    stored && ((row) => stored.rows.get(principalPolicyKey(row))),
  );
}

/**
 * The shared shape/ownership guard every checkpoint comparison runs before
 * trusting a durable pin: the pin must belong to the compared principal and
 * carry a well-formed version and hash.
 */
export function assertPrincipalPolicyCheckpointShape(
  checkpoint: PrincipalPolicyCheckpoint,
  head: PrincipalPolicyCheckpointIdentity,
): void {
  if (
    checkpoint.principalType !== head.principalType ||
    checkpoint.principalId !== head.principalId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "principal policy checkpoint belongs to another principal",
    );
  }
  if (
    !Number.isInteger(checkpoint.version) ||
    checkpoint.version < 1 ||
    checkpoint.stateHash.length === 0
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "principal policy checkpoint is malformed",
    );
  }
}
