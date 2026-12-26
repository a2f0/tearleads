import { expect } from "bun:test";
import { type DatabaseTransaction, db } from "@tearleads/api-shared/postgres";
import { accessManifestHeads, documents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  lockAccessManifestHeadsForShare,
  lockAccessManifestHeadsForUpdate,
} from "../../../src/access/read/accessManifestStore";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../postgresConcurrency";

export function captureSyncError(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

export async function insertManifestHeads(
  objectKind: "container" | "document",
  objectIds: readonly string[],
  organizationId: string,
): Promise<void> {
  await db.insert(accessManifestHeads).values(
    objectIds.map((objectId) => ({
      epoch: 1,
      manifestHash: `manifest:${objectId}`,
      objectId,
      objectKind,
      organizationId,
    })),
  );
}

/**
 * Holds a transaction-scoped lock while starting a contending operation,
 * verifying it remains blocked across `waitMs`, then releasing the lock and
 * returning the contender's result.
 */
export async function runWithHeldTransactionLock<T>(input: {
  readonly acquireLock: (tx: DatabaseTransaction) => Promise<unknown>;
  readonly beforeCommit?: (tx: DatabaseTransaction) => Promise<void>;
  readonly onBlocked?: () => Promise<void>;
  readonly runContender: () => Promise<T>;
}): Promise<{
  readonly result: T;
  readonly settledWhileHeld: boolean;
}> {
  const held = Promise.withResolvers<void>();
  const releaseHold = Promise.withResolvers<void>();
  const holder = db.transaction(async (tx) => {
    await input.acquireLock(tx);
    held.resolve();
    await releaseHold.promise;
    await input.beforeCommit?.(tx);
  });

  await Promise.race([held.promise, holder]);
  let contenderSettled = false;
  const contender = input.runContender().then((value) => {
    contenderSettled = true;
    return value;
  });

  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const settledWhileHeld = contenderSettled;
    await input.onBlocked?.();
    releaseHold.resolve();
    const [, result] = await Promise.all([holder, contender]);
    return {
      result,
      settledWhileHeld,
    };
  } finally {
    releaseHold.resolve();
    await Promise.all([
      holder.catch(() => undefined),
      contender.catch(() => undefined),
    ]);
  }
}

export async function expectManifestHeadUpdateBlocksBehindLock(input: {
  readonly acquireLock: (tx: DatabaseTransaction) => Promise<unknown>;
  readonly contenderIds: readonly string[];
  readonly contenderKind: "container" | "document";
}): Promise<void> {
  const { settledWhileHeld } = await runWithHeldTransactionLock({
    acquireLock: input.acquireLock,
    runContender: () =>
      db.transaction((tx) =>
        lockAccessManifestHeadsForUpdate(
          input.contenderKind,
          [...input.contenderIds],
          tx,
        ),
      ),
  });
  expect(settledWhileHeld).toBe(false);
}

export function expectContainerShareLockBlocksUpdate(
  containerIds: readonly string[],
  contenderContainerId: string,
): Promise<void> {
  return expectManifestHeadUpdateBlocksBehindLock({
    acquireLock: (tx) =>
      lockAccessManifestHeadsForShare("container", [...containerIds], tx),
    contenderIds: [contenderContainerId],
    contenderKind: "container",
  });
}

/**
 * Serializes two contending workflows behind a PostgreSQL row lock so that
 * `startFirst` queues first (matching `firstQueryFragment`), `startSecond`
 * queues behind it (matching `secondQueryFragment`), and both proceed once the
 * lock releases.
 */
export async function runSynchronizedLockRace<First, Second>(input: {
  readonly acquireLock: (tx: DatabaseTransaction) => Promise<void>;
  readonly firstQueryFragment: string;
  readonly secondQueryFragment: string;
  readonly startFirst: () => Promise<First>;
  readonly startSecond: () => Promise<Second>;
}): Promise<readonly [First, Second]> {
  const lock = await holdPostgresLock(input.acquireLock);
  const first = input.startFirst();
  let second: Promise<Second> | undefined;
  let synchronizationError: unknown;
  try {
    await waitForPostgresLockWait({
      blockerPid: lock.backendPid,
      queryFragment: input.firstQueryFragment,
    });
    second = input.startSecond();
    await waitForPostgresLockWait({
      blockerPid: lock.backendPid,
      queryFragment: input.secondQueryFragment,
    });
  } catch (error) {
    synchronizationError = error;
  } finally {
    await lock.release();
  }
  if (synchronizationError) {
    await Promise.allSettled([first, ...(second ? [second] : [])]);
    throw synchronizationError;
  }
  if (!second) {
    throw new Error("Expected second contending operation to start");
  }
  return Promise.all([first, second]);
}

export async function runBehindDocumentUpdateLock(input: {
  readonly bypassedMessage: string;
  readonly documentId: string;
  readonly startContender: () => Promise<void>;
}): Promise<{ readonly blockerReleasedAt: number }> {
  const lock = await holdPostgresLock(async (tx) => {
    await tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, input.documentId))
      .for("update");
  });
  let contender: Promise<void> | undefined;
  let blockerReleasedAt = 0;
  try {
    contender = input.startContender();
    await Promise.race([
      waitForPostgresLockWait({
        blockerPid: lock.backendPid,
        queryFragment: "documents",
      }),
      contender.then(() => {
        throw new Error(input.bypassedMessage);
      }),
    ]);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    blockerReleasedAt = Date.now();
    await lock.release();
    await contender;
    return { blockerReleasedAt };
  } finally {
    await lock.release().catch(() => undefined);
    await contender?.catch(() => undefined);
  }
}
