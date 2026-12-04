import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";

const CONTAINER_PATH_TOO_DEEP_MESSAGE = "Container path exceeds maximum depth";
const CONTAINER_CARRIED_REKEY_LIMIT_MESSAGE =
  "Organization carried descendant rekey limit reached";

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

/**
 * A share, move, or multi-container link would leave the organization above
 * `MAX_ROTATION_CONTAINER_REKEYS` structural carry nodes. A queued container
 * move is abandoned and its previous parent restored so the local tree does
 * not diverge or replay doomed 409s.
 */
export class ContainerCarriedRekeyLimitError extends Error {
  readonly code = CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached;

  constructor() {
    super(CONTAINER_CARRIED_REKEY_LIMIT_MESSAGE);
    this.name = "ContainerCarriedRekeyLimitError";
  }
}

/** Refuse a container path of more than `MAX_CONTAINER_PATH_LENGTH` entries. */
export function assertContainerPathLengthFits(pathLength: number): void {
  if (pathLength > MAX_CONTAINER_PATH_LENGTH)
    throw new ContainerPathTooDeepError();
}

/** The API also checks descendants that this client may not be able to see. */
export function assertContainerChildPathFits(
  parentPath: readonly unknown[],
): void {
  assertContainerPathLengthFits(parentPath.length + 1);
}
