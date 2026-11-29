export type ContainerKekTargetStatus = 404 | 409;

export class ContainerKekTargetError extends Error {
  constructor(
    message: string,
    readonly status: ContainerKekTargetStatus,
    // True only for conditions a client can clear by refreshing its state.
    // Integrity failures share the 409 status but are not retryable, so
    // callers must not turn them into a refresh-and-retry instruction.
    readonly stale = false,
  ) {
    super(message);
    this.name = "ContainerKekTargetError";
  }
}

export const staleContainerKekEpochError = (containerId: string) =>
  new ContainerKekTargetError(
    `Container KEK epoch is stale for container ${containerId}`,
    409,
    true,
  );

export const staleContainerKekParentEdgeError = (containerId: string) =>
  new ContainerKekTargetError(
    `Container KEK parent edge is stale for container ${containerId}`,
    409,
    true,
  );

/**
 * Sanitized non-retryable error for an unrelated sibling binding's container
 * outside the caller's mutated scope: omits container UUIDs and marks
 * `stale = false` because the caller cannot read or repair that sibling.
 */
export const siblingContainerKekError = (detail: string) =>
  new ContainerKekTargetError(
    `${detail} for a sibling binding target`,
    409,
    false,
  );
