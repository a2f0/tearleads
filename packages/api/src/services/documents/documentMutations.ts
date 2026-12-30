import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import { MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES } from "@tearleads/validators/util";
import {
  type CreateDocumentInput,
  type DocumentCreateWorkflowResult,
  type DocumentLinkSetMutationWorkflowResult,
  type DocumentSyncWorkflowResult,
  type MutateDocumentLinkSetInput,
  type PurgeDocumentInput,
  type PurgeDocumentWorkflowResult,
  type QueryDocumentPullsInput,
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
import {
  resolveDocumentPullBatchWithIsolation,
  resolveDocumentPurgeWithTransparencyProof,
} from "../transparency/documentProofAttachment";
import { resolveRuntimeActiveTransparencyLogId } from "../transparency/proofAttachment";

/**
 * Fixed proof-envelope headroom reserved from `MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES`
 * (48 MiB) when an active transparency log is configured so attaching a
 * worst-case 1,024-inclusion `transparencyProof` never pushes a pull page past
 * the isolate memory budget.
 */
const TRANSPARENCY_PROOF_ENVELOPE_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_DOCUMENT_SYNC_BODY_WITH_PROOF_BYTES =
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES -
  TRANSPARENCY_PROOF_ENVELOPE_BUDGET_BYTES;

function clampResponseBytesForTransparency(
  runtime: ApiServiceRuntime,
  requestedMaxBytes?: number | undefined,
): number | undefined {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return requestedMaxBytes;
  }
  return requestedMaxBytes === undefined
    ? MAX_DOCUMENT_SYNC_BODY_WITH_PROOF_BYTES
    : Math.min(requestedMaxBytes, MAX_DOCUMENT_SYNC_BODY_WITH_PROOF_BYTES);
}

export {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
  toDocumentMutationFailureCode,
} from "../../workflows/documents/mutations";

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
  const maxResponseBytes = clampResponseBytesForTransparency(
    runtime,
    input.maxResponseBytes,
  );
  return runDocumentSyncWorkflow(
    runtime.db,
    maxResponseBytes === undefined ? input : { ...input, maxResponseBytes },
    runtime.documentSyncCursorHmacKey,
  );
}

export async function queryDocumentPulls(
  runtime: ApiServiceRuntime,
  input: QueryDocumentPullsInput & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  },
): Promise<Awaited<ReturnType<typeof runQueryDocumentPullsWorkflow>>> {
  const { knownCheckpoints, ...workflowInput } = input;
  const maxBatchResponseBytes = clampResponseBytesForTransparency(
    runtime,
    workflowInput.budget?.maxBatchResponseBytes,
  );
  const response = await runQueryDocumentPullsWorkflow(
    runtime.db,
    maxBatchResponseBytes === undefined
      ? workflowInput
      : {
          ...workflowInput,
          budget: { ...workflowInput.budget, maxBatchResponseBytes },
        },
    runtime.documentSyncCursorHmacKey,
  );
  return resolveDocumentPullBatchWithIsolation(runtime, {
    knownCheckpoints,
    response,
  });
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

export async function getDocumentPurgeProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly documentCheckpointManifestHash?: string | undefined;
    readonly documentId: string;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly userId: string;
  },
): Promise<Awaited<ReturnType<typeof runDocumentPurgeProofWorkflow>>> {
  const { knownCheckpoints, ...workflowInput } = input;
  const response = await runDocumentPurgeProofWorkflow(
    runtime.db,
    workflowInput,
  );
  const { policyEvidence, transparencyProof } =
    await resolveDocumentPurgeWithTransparencyProof(runtime, response, {
      knownCheckpoints,
    });
  return transparencyProof === undefined
    ? { ...response, policyEvidence }
    : { ...response, policyEvidence, transparencyProof };
}
