import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { documentUpdates } from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import { resolveCurrentDocumentKekTargets } from "../../../src/access/read/documentKekTargets";
import { lockSyncDocumentWriteFrontier } from "../../../src/workflows/documents/mutations/syncWriteFrontier";
import { createSignedDocumentSyncRequest } from "../documentUpdateRequests";
import { registeredRootDocument } from "../keyingWriterProjectionKit";
import {
  holdAccessManifestHeadForUpdate,
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../postgresConcurrency";

export const DOCUMENT_CONCURRENCY_TIMEOUT_MS = 30_000;

async function drainQueuedContenders<T>(input: {
  readonly contenders: readonly (() => Promise<T>)[];
  readonly lock: {
    readonly backendPid: number;
    readonly release: () => Promise<void>;
  };
  readonly queryFragment: string;
  readonly secondQueryFragment?: string;
}): Promise<T[]> {
  const pending: Promise<T>[] = [];
  let synchronizationError: unknown;
  try {
    for (const [index, startContender] of input.contenders.entries()) {
      pending.push(startContender());
      const usesDistinctSecondFragment =
        index === 1 && input.secondQueryFragment !== undefined;
      await waitForPostgresLockWait({
        blockerPid: input.lock.backendPid,
        minimumWaiters: usesDistinctSecondFragment ? 1 : index + 1,
        queryFragment: usesDistinctSecondFragment
          ? input.secondQueryFragment
          : input.queryFragment,
      });
    }
  } catch (error) {
    synchronizationError = error;
  } finally {
    await input.lock.release();
  }
  const results = await Promise.all(pending);
  if (synchronizationError) {
    throw synchronizationError;
  }
  return results;
}

export async function queueContendersBehindLock<T>(input: {
  readonly acquire: (tx: DatabaseTransaction) => Promise<void>;
  readonly contenders: readonly (() => Promise<T>)[];
  readonly queryFragment: string;
  readonly secondQueryFragment?: string;
}): Promise<T[]> {
  const lock = await holdPostgresLock(input.acquire);
  return drainQueuedContenders({
    contenders: input.contenders,
    lock,
    queryFragment: input.queryFragment,
    ...(input.secondQueryFragment === undefined
      ? {}
      : { secondQueryFragment: input.secondQueryFragment }),
  });
}

export async function queueContendersBehindHead<T>(input: {
  readonly contenders: readonly (() => Promise<T>)[];
  readonly objectId: string;
  readonly objectKind: "blob" | "container" | "document";
  readonly secondQueryFragment?: string;
}): Promise<T[]> {
  const lock = await holdAccessManifestHeadForUpdate({
    objectId: input.objectId,
    objectKind: input.objectKind,
  });
  return drainQueuedContenders({
    contenders: input.contenders,
    lock,
    queryFragment: "access_manifest_heads",
    ...(input.secondQueryFragment === undefined
      ? {}
      : { secondQueryFragment: input.secondQueryFragment }),
  });
}

export async function runBlockedBehindPostgresLock<T>(input: {
  readonly acquire: (tx: DatabaseTransaction) => Promise<void>;
  readonly queryFragment?: string;
  readonly run: () => Promise<T>;
}): Promise<T> {
  const holder = await holdPostgresLock(input.acquire);
  const pending = input.run();
  try {
    await waitForPostgresLockWait({
      blockerPid: holder.backendPid,
      queryFragment: input.queryFragment ?? "access_manifest_heads",
    });
  } finally {
    await holder.release();
  }
  return pending;
}

export async function lockCurrentDocumentWriteFrontier(input: {
  readonly authorizingContainerIds?: readonly string[];
  readonly documentId: string;
  readonly tx: DatabaseTransaction;
}) {
  const currentTargets = await resolveCurrentDocumentKekTargets(
    input.documentId,
    input.tx,
  );
  await lockSyncDocumentWriteFrontier({
    authorizingContainerIds: [...(input.authorizingContainerIds ?? [])],
    documentId: input.documentId,
    frontier: {
      linkSetManifestHash: currentTargets.linkSetManifestHash,
      linkedContainerIds: currentTargets.targets.map(
        (target) => target.containerId,
      ),
    },
    tx: input.tx,
  });
  return currentTargets;
}

async function insertUncommittedDocumentUpdate(input: {
  readonly documentId: string;
  readonly linkSetEpoch: number;
  readonly owner: TestUser;
  readonly tx: DatabaseTransaction;
  readonly update: DocumentSyncRequest["outgoingUpdates"][number];
  readonly updateId: string;
}): Promise<void> {
  await input.tx.insert(documentUpdates).values({
    accessEpoch: input.linkSetEpoch,
    authorFingerprint: input.owner.fingerprint,
    byteLength: new TextEncoder().encode(input.update.encryptedData).byteLength,
    dependencyVersionVector: input.update.dependencyVersionVector,
    documentId: input.documentId,
    encryptedData: input.update.encryptedData,
    id: input.updateId,
    partialEndVersionVector: input.update.partialEndVersionVector,
    partialStartVersionVector: input.update.partialStartVersionVector,
    plaintextHash: input.update.plaintextHash,
  });
}

export async function setupDocumentWithSignedUpdate() {
  const { created, owner, root } = await registeredRootDocument();
  const { request, updateId } = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  const update = request.outgoingUpdates[0];
  if (!update) throw new Error("Expected a signed outgoing update");
  return { created, owner, request, root, update, updateId };
}

export async function lockFrontierAndInsertUncommittedUpdate(input: {
  readonly documentId: string;
  readonly owner: TestUser;
  readonly tx: DatabaseTransaction;
  readonly update: DocumentSyncRequest["outgoingUpdates"][number];
  readonly updateId: string;
}) {
  const currentTargets = await lockCurrentDocumentWriteFrontier({
    documentId: input.documentId,
    tx: input.tx,
  });
  await insertUncommittedDocumentUpdate({
    documentId: input.documentId,
    linkSetEpoch: currentTargets.linkSetEpoch,
    owner: input.owner,
    tx: input.tx,
    update: input.update,
    updateId: input.updateId,
  });
  return currentTargets;
}
