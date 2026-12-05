import { runDocumentDekLogWorkflow } from "../../workflows/documents/dekLog";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

export { DocumentWriterProjectionError } from "../../workflows/documents/writerProjectionError";

export const getDocumentDekLog = createDatabaseWorkflowService(
  runDocumentDekLogWorkflow,
);
