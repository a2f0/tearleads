import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";

const CONTAINER_PATH_TOO_DEEP_MESSAGE = "Container path exceeds maximum depth";

/**
 * A create or move would leave a path longer than readers accept. The same
 * request never succeeds: a queued move is abandoned, and a queued create
 * waits for a local move to re-arm it.
 */
export class ContainerPathTooDeepError extends Error {
  readonly code = CONTAINER_MUTATION_ERROR_CODES.pathTooDeep;

  constructor() {
    super(CONTAINER_PATH_TOO_DEEP_MESSAGE);
    this.name = "ContainerPathTooDeepError";
  }
}
