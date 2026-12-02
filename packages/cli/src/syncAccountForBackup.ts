import type { OrganizationMembership } from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import type { CliSession } from "./session";
import {
  beforeSeedDeadline,
  discoverSeedDocuments,
} from "./verifySeedDownloads";

// Leave a 10-minute buffer inside the CLI's 65-minute process deadline so a
// near-limit sync still has time to stream the .tbu archive to disk.
const DEFAULT_BACKUP_SYNC_TIMEOUT_MS = 55 * 60_000;

export interface BackupSyncSummary {
  readonly documentCount: number;
  readonly organizationCount: number;
  readonly skippedPausedOrganizationIds: readonly string[];
}

export function selectTargetOrganizations(
  memberships: readonly OrganizationMembership[],
  requestedOrganizationId: string | undefined,
): readonly OrganizationMembership[] {
  if (requestedOrganizationId !== undefined) {
    const match = memberships.find(
      (candidate) => candidate.organizationId === requestedOrganizationId,
    );
    if (!match) {
      throw new Error(
        `You are not a member of organization ${requestedOrganizationId}.`,
      );
    }
    if (match.syncPaused && !match.isPersonalOrganizationOwner) {
      throw new Error(
        `Sync of organization ${requestedOrganizationId} is paused for your devices; resume it in the app to back it up here.`,
      );
    }
    return [match];
  }

  return memberships.filter(
    (membership) =>
      !membership.syncPaused || membership.isPersonalOrganizationOwner,
  );
}

async function syncDocumentForBackup(input: {
  readonly containerId: string;
  readonly deadline: AbortSignal;
  readonly documentId: string;
  readonly includeBlobs: boolean;
  readonly localId: string;
  readonly session: CliSession;
}): Promise<void> {
  const { containerId, deadline, documentId, includeBlobs, localId, session } =
    input;
  const runtime = session.sdk.documents.workflowRuntime(containerId);
  if (!includeBlobs) {
    // workflowRuntime() allocates a fresh BlobAttachmentService per call, so
    // replacing hydration here only affects this document's --no-blobs pull.
    runtime.blobAttachments.hydrateDocumentAttachmentBlobs = async () => [];
  }
  const store = session.sdk.documents.open(
    {
      containerId,
      documentId,
      localId,
    },
    {
      remoteSyncMode: "on-demand",
      workflowRuntime: {
        ...runtime,
        util: {
          ...runtime.util,
          deferAttachmentDetaches: true,
          isRemoteSyncBlocked: (organizationId, direction) =>
            direction !== "pull" ||
            (runtime.util.isRemoteSyncBlocked?.(organizationId, direction) ??
              false),
        },
      },
    },
  );
  const initialized = await beforeSeedDeadline(
    store.ensureInitialized(),
    deadline,
    `Timed out initializing document ${documentId}.`,
  );
  if (!initialized) {
    throw new Error(`Could not initialize document ${documentId} for backup.`);
  }
  const synced = await beforeSeedDeadline(
    store.requestRemoteSyncAndWait(deadline),
    deadline,
    `Timed out syncing document ${documentId}.`,
  );
  if (!synced) {
    throw new Error(`Could not sync document ${documentId} for backup.`);
  }
}

/**
 * Pulls all active organizations, folders, document histories, and (unless
 * `includeBlobs` is false) missing attachment blobs from the API into the
 * session's local database and blob store before exporting a `.tbu` backup.
 */
export async function syncAccountForBackup(input: {
  readonly includeBlobs: boolean;
  readonly organizationId?: string | undefined;
  readonly session: CliSession;
  readonly timeoutMs?: number | undefined;
}): Promise<BackupSyncSummary> {
  const { includeBlobs, organizationId, session } = input;
  const timeoutMs = input.timeoutMs ?? DEFAULT_BACKUP_SYNC_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const deadline = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    session.signal,
  ]);
  const { sdk, tracer } = session;

  const memberships = await tracer.span("read memberships", () =>
    beforeSeedDeadline(
      sdk.organizations.memberships.refresh(),
      deadline,
      "Timed out reading organization memberships.",
    ),
  );
  if (!memberships) {
    throw new Error("Could not read organization memberships from the API.");
  }

  const targetOrganizations = selectTargetOrganizations(
    memberships,
    organizationId,
  );
  const skippedPausedOrganizationIds =
    organizationId === undefined
      ? memberships
          .filter(
            (membership) =>
              membership.syncPaused && !membership.isPersonalOrganizationOwner,
          )
          .map((membership) => membership.organizationId)
      : [];
  const syncedDocumentIds = new Set<string>();

  for (const membership of targetOrganizations) {
    deadline.throwIfAborted();
    const orgId = membership.organizationId;
    const remainingMs = Math.max(1_000, deadlineMs - Date.now());
    const { nodes } = await loadFolderTree(session, {
      organizationId: orgId,
      timeoutMs: remainingMs,
    });
    const folderIds = nodes
      .filter((node) => node.organizationId === orgId)
      .map((node) => node.id);

    const queries = sdk.containerContents.documentQueries();
    for await (const { containerId, row } of discoverSeedDocuments(
      folderIds,
      (id, onPending) =>
        sdk.containerContents.discoverContainerDocuments(id, {
          onPendingDiscovery: (delay) => {
            tracer.event(`waiting ${delay} ms for document discovery in ${id}`);
            onPending(delay);
          },
        }),
      queries.listLinkedContainerIdsByDocumentIds,
      { signal: deadline },
    )) {
      if (!row.documentId || syncedDocumentIds.has(row.documentId)) {
        continue;
      }
      syncedDocumentIds.add(row.documentId);
      const docId = row.documentId;
      await tracer.span(`sync document ${syncedDocumentIds.size}`, () =>
        syncDocumentForBackup({
          containerId,
          deadline,
          documentId: docId,
          includeBlobs,
          localId: row.id,
          session,
        }),
      );
    }
  }

  session.assertNoFailures();
  return {
    documentCount: syncedDocumentIds.size,
    organizationCount: targetOrganizations.length,
    skippedPausedOrganizationIds,
  };
}
