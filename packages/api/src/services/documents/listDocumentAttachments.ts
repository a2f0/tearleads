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
  runListRecoverableDocumentAttachmentsPage,
  runListRecoverableDocumentAttachmentsWorkflow,
} from "../../workflows/documents/listRecoverableDocumentAttachments";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import type { ApiServiceRuntime } from "../runtime";
import { resolveAttachmentListTransparencyProof } from "../transparency/attachmentProofAttachment";
import { resolveRuntimeActiveTransparencyLogId } from "../transparency/proofAttachment";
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
  const transparencyProof = await resolveAttachmentListTransparencyProof(
    runtime,
    { attachments: response.attachments, documentId: input.documentId },
    { knownCheckpoints },
  );
  return transparencyProof === undefined
    ? response
    : { ...response, transparencyProof };
}

export async function listRecoverableDocumentAttachments(
  runtime: ApiServiceRuntime,
  input: ListRecoverableDocumentAttachmentsInput,
): Promise<ListRecoverableDocumentAttachmentsResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return runListRecoverableDocumentAttachmentsWorkflow(
      runtime.db,
      workflowInput,
    );
  }

  const collected: RecoverableBlobAttachmentSummary[] = [];
  const bindingLeavesByKey = new Map<string, CanonicalTransparencyLeaf>();
  const manifestLeavesByHash = new Map<string, CanonicalTransparencyLeaf>();
  let afterBindingId = workflowInput.afterBindingId;
  let beforeDetachedAt = workflowInput.beforeDetachedAt;
  let pageLimit = 0;

  for (let scan = 0; scan < MAX_RECOVERABLE_ISOLATION_SCANS; scan += 1) {
    const page = await runListRecoverableDocumentAttachmentsPage(runtime.db, {
      ...workflowInput,
      afterBindingId,
      beforeDetachedAt,
    });
    pageLimit = page.pageLimit;
    const filtered = await filterProvableRecoverableAttachments(runtime, {
      attachments: page.attachments,
      documentId: input.documentId,
    });
    for (const [key, leaf] of filtered.bindingLeavesByKey) {
      bindingLeavesByKey.set(key, leaf);
    }
    for (const [hash, leaf] of filtered.manifestLeavesByHash) {
      manifestLeavesByHash.set(hash, leaf);
    }
    for (const attachment of filtered.attachments) {
      collected.push(attachment);
      if (collected.length >= pageLimit) break;
    }
    if (
      collected.length >= pageLimit ||
      page.exhausted ||
      page.nextCursor === undefined
    ) {
      break;
    }
    afterBindingId = page.nextCursor.afterBindingId;
    beforeDetachedAt = page.nextCursor.beforeDetachedAt;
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
