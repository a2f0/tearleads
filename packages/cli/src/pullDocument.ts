import type { DocumentSnapshot } from "@tearleads/client-sdk";
import type { CliSession } from "./session";
import { beforeSeedDeadline } from "./verifySeedDownloads";

/**
 * Opens a document that only pulls, waits until it holds what the API has,
 * and returns its snapshot. It never pushes, so reading an account (for a
 * backup or an export) cannot change it. Without `includeBlobs` it fetches
 * no attachment bytes.
 */
export async function pullDocument(input: {
  readonly containerId: string;
  readonly deadline: AbortSignal;
  readonly documentId: string;
  readonly includeBlobs: boolean;
  readonly localId: string;
  readonly session: CliSession;
}): Promise<DocumentSnapshot> {
  const { containerId, deadline, documentId, includeBlobs, localId, session } =
    input;
  const runtime = session.sdk.documents.workflowRuntime(containerId);
  if (!includeBlobs) {
    // workflowRuntime() allocates a fresh BlobAttachmentService per call, so
    // replacing hydration here only affects this document's pull.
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
    throw new Error(`Could not initialize document ${documentId}.`);
  }
  const synced = await beforeSeedDeadline(
    store.requestRemoteSyncAndWait(deadline),
    deadline,
    `Timed out syncing document ${documentId}.`,
  );
  if (!synced) {
    throw new Error(`Could not sync document ${documentId}.`);
  }
  return store.getSnapshot();
}
