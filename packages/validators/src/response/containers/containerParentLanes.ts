import { z } from "zod";
import { containerParentLaneResponseUniqueIdsRefinement } from "../../containerReadRefinements";
import {
  ContainerReadLaneIdSchema,
  MAX_CONTAINER_PARENT_LANES,
  refineContainerReadLaneResults,
} from "../../containerReadSchemas";
import { ContainerSystemSlotSchema } from "../../containerSystemSlot";
import { refinedSchema } from "../../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyArraySchema,
  schemaGuard,
  whenWellFormed,
} from "../../schema";
import { EffectiveAccessLevelSchema } from "../accessLevel";
import { SyncWatermarkSchema } from "../syncWatermark";
import { ListContainersResponseSchema } from "./container";
import { ContainerLaneFailureResultSchema } from "./containerLaneFailure";

const ContainerParentLaneIdItemSchema = z.strictObject({
  effectiveAccessLevel: EffectiveAccessLevelSchema,
  id: z.string(),
  organizationId: z.string(),
  parentId: z.string().nullable(),
  systemSlot: ContainerSystemSlotSchema.nullable().optional(),
});

/**
 * Compact verified root-lane membership page returned when `idsOnly: true` is
 * requested: verified ids, placement metadata, and effective access level
 * without metadata update counts, tombstones, or full container summaries.
 */
const ContainerParentLaneIdsPageSchema = z.strictObject({
  hasMore: z.boolean(),
  items: arraySchema(ContainerParentLaneIdItemSchema),
  nextWatermark: SyncWatermarkSchema.nullable(),
});

export type ContainerParentLaneIdsPage = z.infer<
  typeof ContainerParentLaneIdsPageSchema
>;

const ContainerParentLaneResultSchema = z.union([
  z.strictObject({
    laneId: ContainerReadLaneIdSchema,
    page: ListContainersResponseSchema,
  }),
  z.strictObject({
    idsPage: ContainerParentLaneIdsPageSchema,
    laneId: ContainerReadLaneIdSchema,
  }),
  ContainerLaneFailureResultSchema,
]);

const ListContainerParentLanesResponseViewSchema = z.strictObject({
  results: boundedNonEmptyArraySchema(
    ContainerParentLaneResultSchema,
    MAX_CONTAINER_PARENT_LANES,
  ),
});

export const ListContainerParentLanesResponseSchema = refinedSchema(
  ListContainerParentLanesResponseViewSchema,
  [containerParentLaneResponseUniqueIdsRefinement],
  refineContainerReadLaneResults("Container parent lane"),
  whenWellFormed,
);

export type ListContainerParentLanesResponse = z.infer<
  typeof ListContainerParentLanesResponseSchema
>;

export const isListContainerParentLanesResponse = schemaGuard(
  ListContainerParentLanesResponseSchema,
);
