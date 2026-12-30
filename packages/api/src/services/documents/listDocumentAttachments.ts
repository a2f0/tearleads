import { MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE } from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
  RecoverableBlobAttachmentSummary,
} from "@tearleads/validators/response";
import {
  ListDocumentAttachmentsError,
  runListDocumentAttachmentsWorkflow,
} from "../../workflows/documents/listDocumentAttachments";
import {
  resolveRecoverablePageLimit,
  runListRecoverableDocumentAttachmentsPage,
  runListRecoverableDocumentAttachmentsWorkflow,
} from "../../workflows/documents/listRecoverableDocumentAttachments";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import type { TransparencyDrainGuard } from "../../workflows/transparency/proofEnvelope";
import type { ApiServiceRuntime } from "../runtime";
import { resolveAttachmentListWithTransparencyProof } from "../transparency/attachmentProofAttachment";
import {
  resolveRuntimeActiveTransparencyLogId,
  TransparencyProofServiceError,
} from "../transparency/proofAttachment";
import {
  assembleFilteredAttachmentListProof,
  filterProvableRecoverableAttachments,
} from "../transparency/recoverableAttachmentProof";

interface ListDocumentAttachmentsInput {
  readonly documentId: string;
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  readonly userId: string;
}

interface ListRecoverableDocumentAttachmentsInput
  extends ListDocumentAttachmentsInput {
  readonly afterBindingId?: string | undefined;
  readonly beforeDetachedAt?: string | undefined;
  readonly limit?: number | undefined;
  readonly maxIsolationScans?: number | undefined;
  readonly slotId?: string | undefined;
}

const MAX_RECOVERABLE_ISOLATION_SCANS = 10;

export { ListDocumentAttachmentsError };

export async function listDocumentAttachments(
  runtime: ApiServiceRuntime,
  input: ListDocumentAttachmentsInput,
): Promise<ListDocumentAttachmentsResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const response = await runListDocumentAttachmentsWorkflow(
    runtime.db,
    workflowInput,
  );
  const { attachments, transparencyProof } =
    await resolveAttachmentListWithTransparencyProof(
      runtime,
      { attachments: response.attachments, documentId: input.documentId },
      { knownCheckpoints },
    );
  return transparencyProof === undefined
    ? { ...response, attachments: [...attachments] }
    : { ...response, attachments: [...attachments], transparencyProof };
}

function mergeMapEntries<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>) {
  for (const [key, value] of source) {
    target.set(key, value);
  }
}

function appendUpToLimit<T>(
  target: T[],
  source: readonly T[],
  limit: number,
): void {
  const remaining = limit - target.length;
  if (remaining <= 0) return;
  target.push(...source.slice(0, remaining));
}

export async function listRecoverableDocumentAttachments(
  runtime: ApiServiceRuntime,
  input: ListRecoverableDocumentAttachmentsInput,
): Promise<ListRecoverableDocumentAttachmentsResponse> {
  const { knownCheckpoints, maxIsolationScans, ...workflowInput } = input;
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return runListRecoverableDocumentAttachmentsWorkflow(
      runtime.db,
      workflowInput,
    );
  }

  const requestedLimit = resolveRecoverablePageLimit(workflowInput.limit);
  const scanCap = Math.max(
    1,
    Math.trunc(maxIsolationScans ?? MAX_RECOVERABLE_ISOLATION_SCANS),
  );
  const collected: RecoverableBlobAttachmentSummary[] = [];
  const bindingLeavesByKey = new Map<string, CanonicalTransparencyLeaf>();
  const manifestLeavesByHash = new Map<string, CanonicalTransparencyLeaf>();
  const drainGuard: TransparencyDrainGuard = { drained: false };
  let afterBindingId = workflowInput.afterBindingId;
  let beforeDetachedAt = workflowInput.beforeDetachedAt;
  let exhausted = true;

  for (let scan = 0; scan < scanCap; scan += 1) {
    const page = await runListRecoverableDocumentAttachmentsPage(runtime.db, {
      ...workflowInput,
      afterBindingId,
      beforeDetachedAt,
      limit: MAX_RECOVERABLE_DOCUMENT_ATTACHMENTS_PAGE_SIZE,
    });
    exhausted = page.exhausted;
    const filtered = await filterProvableRecoverableAttachments(runtime, {
      attachments: page.attachments,
      documentId: input.documentId,
      drainGuard,
    });
    mergeMapEntries(bindingLeavesByKey, filtered.bindingLeavesByKey);
    mergeMapEntries(manifestLeavesByHash, filtered.manifestLeavesByHash);
    appendUpToLimit(collected, filtered.attachments, requestedLimit);
    if (
      collected.length >= requestedLimit ||
      page.exhausted ||
      page.nextCursor === undefined
    ) {
      break;
    }
    afterBindingId = page.nextCursor.afterBindingId;
    beforeDetachedAt = page.nextCursor.beforeDetachedAt;
  }

  if (collected.length === 0 && !exhausted) {
    throw new TransparencyProofServiceError(
      "Recoverable attachments scan exhausted before finding provable entries",
      503,
    );
  }

  const transparencyProof = await assembleFilteredAttachmentListProof(
    runtime,
    {
      attachments: collected,
      bindingLeavesByKey,
      documentId: input.documentId,
      manifestLeavesByHash,
    },
    { knownCheckpoints },
  );
  return transparencyProof === undefined
    ? { attachments: collected }
    : { attachments: collected, transparencyProof };
}
