import { z } from "zod";
import { containerDocumentLaneResponseUniqueIdsRefinement } from "../../containerReadRefinements";
import {
  ContainerReadLaneIdSchema,
  MAX_CONTAINER_DOCUMENT_LANES,
  refineContainerReadLaneResults,
} from "../../containerReadSchemas";
import { refinedSchema } from "../../jsonSchema";
import {
  boundedNonEmptyArraySchema,
  schemaGuard,
  whenWellFormed,
} from "../../schema";
import { ListContainerDocumentsResponseSchema } from "../documents/document";
import { ContainerLaneFailureResultSchema } from "./containerLaneFailure";

const ContainerDocumentLaneResultSchema = z.union([
  z.strictObject({
    laneId: ContainerReadLaneIdSchema,
    page: ListContainerDocumentsResponseSchema,
  }),
  ContainerLaneFailureResultSchema,
]);

const ListContainerDocumentLanesResponseViewSchema = z.strictObject({
  results: boundedNonEmptyArraySchema(
    ContainerDocumentLaneResultSchema,
    MAX_CONTAINER_DOCUMENT_LANES,
  ),
});

export const ListContainerDocumentLanesResponseSchema = refinedSchema(
  ListContainerDocumentLanesResponseViewSchema,
  [containerDocumentLaneResponseUniqueIdsRefinement],
  refineContainerReadLaneResults("Container document lane"),
  whenWellFormed,
);

export type ListContainerDocumentLanesResponse = z.infer<
  typeof ListContainerDocumentLanesResponseSchema
>;

export const isListContainerDocumentLanesResponse = schemaGuard(
  ListContainerDocumentLanesResponseSchema,
);
