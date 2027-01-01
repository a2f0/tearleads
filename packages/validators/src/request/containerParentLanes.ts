import { z } from "zod";
import {
  containerParentLaneRequestPageTotalRefinement,
  containerParentLaneRequestUniqueIdsRefinement,
} from "../containerReadRefinements";
import {
  ContainerReadLaneIdSchema,
  ContainerReadLaneWatermarkSchema,
  MAX_CONTAINER_PARENT_LANES,
  refineContainerReadLaneRequests,
} from "../containerReadSchemas";
import {
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  boundedNonEmptyArraySchema,
  boundedPositiveIntegerSchema,
  uuidV4StringSchema,
  whenWellFormed,
} from "../schema";

export {
  DEFAULT_CONTAINER_READ_LANE_PAGE_LIMIT as DEFAULT_CONTAINER_PARENT_LANE_PAGE_LIMIT,
  MAX_CONTAINER_PARENT_LANES,
  MAX_CONTAINER_READ_LANE_BATCH_PAGE_TOTAL as MAX_CONTAINER_PARENT_LANE_PAGE_TOTAL,
} from "../containerReadSchemas";

const ContainerParentLaneRequestSchema = z.strictObject({
  /** When true (root lane only), returns membership ids instead of full summaries. */
  idsOnly: z.literal(true).optional(),
  laneId: ContainerReadLaneIdSchema,
  limit: boundedPositiveIntegerSchema(500).optional(),
  parentId: uuidV4StringSchema.nullable(),
  watermark: ContainerReadLaneWatermarkSchema.nullable(),
});

const ListContainerParentLanesRequestViewSchema = z.strictObject({
  lanes: boundedNonEmptyArraySchema(
    ContainerParentLaneRequestSchema,
    MAX_CONTAINER_PARENT_LANES,
  ),
});

export const ListContainerParentLanesRequestSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      ListContainerParentLanesRequestViewSchema.superRefine(
        refineContainerReadLaneRequests("Container parent lane"),
        whenWellFormed,
      ),
      ListContainerParentLanesRequestViewSchema,
    ),
    [
      containerParentLaneRequestUniqueIdsRefinement,
      containerParentLaneRequestPageTotalRefinement,
    ],
  );

export type ListContainerParentLanesRequest = z.infer<
  typeof ListContainerParentLanesRequestSchema
>;

export function isListContainerParentLanesRequest(
  value: unknown,
): value is ListContainerParentLanesRequest {
  return ListContainerParentLanesRequestSchema.safeParse(value).success;
}
