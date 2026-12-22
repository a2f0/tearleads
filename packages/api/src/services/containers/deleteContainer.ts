import {
  DeleteContainerError,
  type DeleteContainerOutcome,
} from "../../workflows/containers/containerDeletion";
import {
  type DeleteContainerInput,
  type DeleteSignedContainerInput,
  deleteContainer as runDeleteContainerWorkflow,
  deleteSignedContainer as runDeleteSignedContainerWorkflow,
} from "../../workflows/containers/deleteContainer";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

export { DeleteContainerError, type DeleteContainerOutcome };

export const deleteContainer = createDatabaseWorkflowService<
  DeleteContainerInput,
  DeleteContainerOutcome
>(runDeleteContainerWorkflow);

export const deleteSignedContainer = createDatabaseWorkflowService<
  DeleteSignedContainerInput,
  DeleteContainerOutcome
>(runDeleteSignedContainerWorkflow);
