import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import {
  ListDocumentAttachmentsError,
  runListDocumentAttachmentsWorkflow,
} from "../../workflows/documents/listDocumentAttachments";
import { runListRecoverableDocumentAttachmentsWorkflow } from "../../workflows/documents/listRecoverableDocumentAttachments";
import type { ApiServiceRuntime } from "../runtime";
import { resolveAttachmentListTransparencyProof } from "../transparency/attachmentProofAttachment";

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
  const response = await runListRecoverableDocumentAttachmentsWorkflow(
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
