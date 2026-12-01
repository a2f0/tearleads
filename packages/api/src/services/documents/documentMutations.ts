import {
  type AllowDocumentPeerRestoreInput,
  type CreateDocumentInput,
  type DocumentCreateWorkflowResult,
  type DocumentLinkSetMutationWorkflowResult,
  type DocumentPeerRestoreAllowWorkflowResult,
  type DocumentSyncWorkflowResult,
  type MutateDocumentLinkSetInput,
  type PurgeDocumentInput,
  type PurgeDocumentWorkflowResult,
  type QueryDocumentPullsInput,
  runAllowDocumentPeerRestoreWorkflow,
  runCreateDocumentWorkflow,
  runDocumentLinkSetMutationWorkflow,
  runDocumentPurgeProofWorkflow,
  runDocumentSyncWorkflow,
  runPurgeDocumentWorkflow,
  runQueryDocumentPullsWorkflow,
  type SyncDocumentInput,
} from "../../workflows/documents/mutations";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import type { ApiServiceRuntime } from "../runtime";

export {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
} from "../../workflows/documents/mutations";

export const allowDocumentPeerRestore = createDatabaseWorkflowService<
  AllowDocumentPeerRestoreInput,
  DocumentPeerRestoreAllowWorkflowResult
>(runAllowDocumentPeerRestoreWorkflow);

export const createDocument = createDatabaseWorkflowService<
  CreateDocumentInput,
  DocumentCreateWorkflowResult
>(runCreateDocumentWorkflow);

export const mutateDocumentLinkSet = createDatabaseWorkflowService<
  MutateDocumentLinkSetInput,
  DocumentLinkSetMutationWorkflowResult
>(runDocumentLinkSetMutationWorkflow);

export function syncDocument(
  runtime: ApiServiceRuntime,
  input: SyncDocumentInput,
): Promise<DocumentSyncWorkflowResult> {
  return runDocumentSyncWorkflow(
    runtime.db,
    input,
    runtime.documentSyncCursorHmacKey,
  );
}

export function queryDocumentPulls(
  runtime: ApiServiceRuntime,
  input: QueryDocumentPullsInput,
): Promise<Awaited<ReturnType<typeof runQueryDocumentPullsWorkflow>>> {
  return runQueryDocumentPullsWorkflow(
    runtime.db,
    input,
    runtime.documentSyncCursorHmacKey,
  );
}

export async function purgeDocument(
  runtime: ApiServiceRuntime,
  input: PurgeDocumentInput,
): Promise<PurgeDocumentWorkflowResult> {
  const result = await runPurgeDocumentWorkflow(runtime.db, input);

  // The workflow committed the row deletions and returned the object-store keys
  // for blobs that became fully orphaned. Delete those bytes after commit (in
  // parallel — they are independent): a rollback never leaves dangling
  // references, and a storage failure here only leaks reclaimable bytes rather
  // than failing the purge.
  await Promise.all(
    result.response.reclaimedBlobStorageKeys.map(async (storageKey) => {
      try {
        await runtime.blobObjectStore.deleteObject(storageKey);
      } catch {
        // Best-effort: the blob row is already gone, so leave the bytes for a
        // future sweep.
      }
    }),
  );

  return result;
}

export function getDocumentPurgeProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly documentCheckpointManifestHash?: string | undefined;
    readonly documentId: string;
    readonly userId: string;
  },
): Promise<Awaited<ReturnType<typeof runDocumentPurgeProofWorkflow>>> {
  return runDocumentPurgeProofWorkflow(runtime.db, input);
}
