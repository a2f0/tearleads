import {
  DeleteContainerError,
  type DeleteContainerOutcome,
} from "../../workflows/containers/containerDeletion";
import {
  type DeleteContainerInput,
  deleteContainer as runDeleteContainerWorkflow,
} from "../../workflows/containers/deleteContainer";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

export { DeleteContainerError };

export const deleteContainer = createDatabaseWorkflowService<
  DeleteContainerInput,
  DeleteContainerOutcome
>(runDeleteContainerWorkflow);
