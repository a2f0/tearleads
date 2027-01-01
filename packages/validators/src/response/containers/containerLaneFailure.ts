import { z } from "zod";
import { ContainerReadLaneIdSchema } from "../../containerReadSchemas";
import { batchFailureSchema } from "../batchFailure";
import { CONTAINER_NOT_FOUND_ERROR_CODE } from "./containerNotFoundError";

/**
 * A lane that failed on its own, by the readable-container gate or a
 * consistency error. The other lanes still list, so one unreadable or
 * inconsistent container cannot block discovery of the rest. Only a positive
 * absence proof (404) carries `container_not_found`.
 */
export const ContainerLaneFailureResultSchema = z.strictObject({
  failure: batchFailureSchema(z.literal(CONTAINER_NOT_FOUND_ERROR_CODE)),
  laneId: ContainerReadLaneIdSchema,
});
