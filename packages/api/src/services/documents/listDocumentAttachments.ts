import type {
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import {
  ListDocumentAttachmentsError,
  runListDocumentAttachmentsWorkflow,
} from "../../workflows/documents/listDocumentAttachments";
import { runListRecoverableDocumentAttachmentsWorkflow } from "../../workflows/documents/listRecoverableDocumentAttachments";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

interface ListDocumentAttachmentsInput {
  documentId: string;
  userId: string;
}

interface ListRecoverableDocumentAttachmentsInput
  extends ListDocumentAttachmentsInput {
  readonly afterBindingId?: string | undefined;
  readonly beforeDetachedAt?: string | undefined;
  readonly limit?: number | undefined;
  readonly slotId?: string | undefined;
}

export { ListDocumentAttachmentsError };

export const listDocumentAttachments = createDatabaseWorkflowService<
  ListDocumentAttachmentsInput,
  ListDocumentAttachmentsResponse
>(runListDocumentAttachmentsWorkflow);

export const listRecoverableDocumentAttachments = createDatabaseWorkflowService<
  ListRecoverableDocumentAttachmentsInput,
  ListRecoverableDocumentAttachmentsResponse
>(runListRecoverableDocumentAttachmentsWorkflow);
