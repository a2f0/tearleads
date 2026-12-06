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

export { ListDocumentAttachmentsError };

export const listDocumentAttachments = createDatabaseWorkflowService<
  ListDocumentAttachmentsInput,
  ListDocumentAttachmentsResponse
>(runListDocumentAttachmentsWorkflow);

export const listRecoverableDocumentAttachments = createDatabaseWorkflowService<
  ListDocumentAttachmentsInput,
  ListRecoverableDocumentAttachmentsResponse
>(runListRecoverableDocumentAttachmentsWorkflow);
