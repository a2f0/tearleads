import {
  type containerKeyEpochs,
  containerKeyWraps,
} from "@tearleads/api-shared/schema";
import type {
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
} from "@tearleads/crypto";
import {
  CONTAINER_KEK_KEYRING_SEAL_SUITE,
  CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
} from "@tearleads/crypto";
import { and, eq } from "drizzle-orm";

export interface StoredContainerKeyEpoch extends ContainerKeyEpoch {
  readonly createdAt: Date;
  readonly keyring: ContainerKekKeyring | null;
  readonly predecessorBridge: ContainerKekPredecessorBridge | null;
}

export interface StoredContainerKeyWrap extends ContainerKeyWrap {
  readonly id: string;
}

function predecessorBridgeFromRow(
  row: typeof containerKeyEpochs.$inferSelect,
): ContainerKekPredecessorBridge | null {
  const predecessorId = row.predecessorContainerKeyEpochId;
  const bridgeVersion = row.predecessorBridgeVersion;
  const bridgeSuite = row.predecessorBridgeSuite;
  const bridgeIv = row.predecessorBridgeIv;
  const wrappedPredecessorKey = row.wrappedPredecessorKey;
  if (
    predecessorId === null &&
    bridgeVersion === null &&
    bridgeSuite === null &&
    bridgeIv === null &&
    wrappedPredecessorKey === null
  ) {
    return null;
  }
  if (
    predecessorId === null ||
    bridgeVersion === null ||
    bridgeSuite === null ||
    bridgeIv === null ||
    wrappedPredecessorKey === null
  ) {
    throw new Error("Container key predecessor bridge is incomplete");
  }
  if (
    bridgeVersion !== 1 ||
    bridgeSuite !== CONTAINER_KEK_PREDECESSOR_WRAP_SUITE
  ) {
    throw new Error("Container key predecessor bridge suite is unsupported");
  }

  return {
    version: 1,
    wrappingSuite: CONTAINER_KEK_PREDECESSOR_WRAP_SUITE,
    containerId: row.containerId,
    predecessorContainerKeyEpochId: predecessorId,
    successorContainerKeyEpochId: row.id,
    iv: bridgeIv,
    wrappedKey: wrappedPredecessorKey,
  };
}

function keyringFromRow(
  row: typeof containerKeyEpochs.$inferSelect,
): ContainerKekKeyring | null {
  const keyringIv = row.keyringIv;
  const sealedKeyring = row.sealedKeyring;
  if (keyringIv === null && sealedKeyring === null) {
    return null;
  }
  if (keyringIv === null || sealedKeyring === null) {
    throw new Error("Container KEK keyring is incomplete");
  }

  return {
    version: 1,
    sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
    containerId: row.containerId,
    containerKeyEpochId: row.id,
    iv: keyringIv,
    sealed: sealedKeyring,
  };
}

function nullableEqual<T>(
  left: T | null,
  right: T | null,
  equals: (a: T, b: T) => boolean,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return equals(left, right);
}

export function toStoredContainerKeyEpoch(
  row: typeof containerKeyEpochs.$inferSelect,
): StoredContainerKeyEpoch {
  return {
    ...toContainerKeyEpoch(row),
    createdAt: row.createdAt,
    keyring: keyringFromRow(row),
    predecessorBridge: predecessorBridgeFromRow(row),
  };
}

export async function firstStoredContainerKeyEpoch(
  query: PromiseLike<readonly (typeof containerKeyEpochs.$inferSelect)[]>,
): Promise<StoredContainerKeyEpoch | null> {
  const [row] = await query;
  return row ? toStoredContainerKeyEpoch(row) : null;
}

export function predecessorBridgesEqual(
  left: ContainerKekPredecessorBridge | null,
  right: ContainerKekPredecessorBridge | null,
): boolean {
  return nullableEqual(
    left,
    right,
    (a, b) =>
      a.version === b.version &&
      a.wrappingSuite === b.wrappingSuite &&
      a.containerId === b.containerId &&
      a.predecessorContainerKeyEpochId === b.predecessorContainerKeyEpochId &&
      a.successorContainerKeyEpochId === b.successorContainerKeyEpochId &&
      a.iv === b.iv &&
      a.wrappedKey === b.wrappedKey,
  );
}

export function keyringsEqual(
  left: ContainerKekKeyring | null,
  right: ContainerKekKeyring | null,
): boolean {
  return nullableEqual(
    left,
    right,
    (a, b) =>
      a.version === b.version &&
      a.sealingSuite === b.sealingSuite &&
      a.containerId === b.containerId &&
      a.containerKeyEpochId === b.containerKeyEpochId &&
      a.iv === b.iv &&
      a.sealed === b.sealed,
  );
}

export function toStoredContainerKeyWrap(
  row: typeof containerKeyWraps.$inferSelect,
): StoredContainerKeyWrap {
  return {
    id: row.id,
    ...toContainerKeyWrap(row),
  };
}

export function toContainerKeyEpoch({
  id,
  containerId,
  keyEpoch,
  accessManifestHash,
  parentContainerKeyEpochId,
  createdByEventHash,
  createdByManifestHash,
}: ContainerKeyEpoch) {
  return {
    id,
    containerId,
    keyEpoch,
    accessManifestHash,
    parentContainerKeyEpochId,
    createdByEventHash,
    createdByManifestHash,
  } satisfies ContainerKeyEpoch;
}

export function toContainerKeyWrap({
  containerKeyEpochId,
  recipientKind,
  recipientId,
  recipientKeyEpochId,
  recipientKeyFingerprint,
  kemCipherText,
  wrappedKey,
  wrapManifestHash,
}: ContainerKeyWrap) {
  return {
    containerKeyEpochId,
    recipientKind,
    recipientId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
    kemCipherText,
    wrappedKey,
    wrapManifestHash,
  } satisfies ContainerKeyWrap;
}

export function containerKeyWrapConflictWhere(wrap: ContainerKeyWrap) {
  return and(
    eq(containerKeyWraps.containerKeyEpochId, wrap.containerKeyEpochId),
    eq(containerKeyWraps.recipientKind, wrap.recipientKind),
    eq(containerKeyWraps.recipientId, wrap.recipientId),
    eq(containerKeyWraps.recipientKeyEpochId, wrap.recipientKeyEpochId),
  );
}

interface ContainerKeyWrapConflictTarget {
  readonly containerKeyEpochId: string;
  readonly recipientKind: ContainerKeyWrap["recipientKind"];
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
}

export function containerKeyWrapConflictKey(
  wrap: ContainerKeyWrapConflictTarget,
): string {
  return [
    wrap.containerKeyEpochId,
    wrap.recipientKind,
    wrap.recipientId,
    wrap.recipientKeyEpochId,
  ].join(":");
}
