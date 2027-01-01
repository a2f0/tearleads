import { z } from "zod";
import {
  containerDocumentLaneRequestPageTotalRefinement,
  containerDocumentLaneRequestUniqueIdsRefinement,
} from "../containerReadRefinements";
import {
  ContainerReadLaneIdSchema,
  ContainerReadLaneWatermarkSchema,
  MAX_CONTAINER_DOCUMENT_LANES,
  MAX_CONTAINER_READ_LANE_BATCH_PAGE_TOTAL,
  refineContainerReadLaneRequests,
} from "../containerReadSchemas";
import { refinedSchema } from "../jsonSchema";
import {
  boundedNonEmptyArraySchema,
  boundedPositiveIntegerSchema,
  schemaGuard,
  uuidV4StringSchema,
  whenWellFormed,
} from "../schema";

export {
  DEFAULT_CONTAINER_READ_LANE_PAGE_LIMIT as DEFAULT_CONTAINER_DOCUMENT_LANE_PAGE_LIMIT,
  MAX_CONTAINER_DOCUMENT_LANES,
  MAX_CONTAINER_READ_LANE_BATCH_PAGE_TOTAL as MAX_CONTAINER_DOCUMENT_LANE_PAGE_TOTAL,
} from "../containerReadSchemas";

const ContainerDocumentLaneRequestSchema = z.strictObject({
  containerId: uuidV4StringSchema,
  /**
   * When true, the lane's page carries each listed document's head (its id,
   * access head, and update count) in `heads` instead of its full summary in
   * `items`. The lane lists the same rows.
   */
  headsOnly: z.literal(true).optional(),
  laneId: ContainerReadLaneIdSchema,
  limit: boundedPositiveIntegerSchema(
    MAX_CONTAINER_READ_LANE_BATCH_PAGE_TOTAL,
  ).optional(),
  watermark: ContainerReadLaneWatermarkSchema.nullable(),
});

const ListContainerDocumentLanesRequestViewSchema = z.strictObject({
  afterParentPage: z
    .strictObject({
      parentId: uuidV4StringSchema.nullable(),
      watermark: ContainerReadLaneWatermarkSchema,
    })
    .optional(),
  lanes: boundedNonEmptyArraySchema(
    ContainerDocumentLaneRequestSchema,
    MAX_CONTAINER_DOCUMENT_LANES,
  ),
});

export const ListContainerDocumentLanesRequestSchema = refinedSchema(
  ListContainerDocumentLanesRequestViewSchema,
  [
    containerDocumentLaneRequestUniqueIdsRefinement,
    containerDocumentLaneRequestPageTotalRefinement,
  ],
  refineContainerReadLaneRequests("Container document lane"),
  whenWellFormed,
);

export type ListContainerDocumentLanesRequest = z.infer<
  typeof ListContainerDocumentLanesRequestSchema
>;

export const isListContainerDocumentLanesRequest = schemaGuard(
  ListContainerDocumentLanesRequestSchema,
);
