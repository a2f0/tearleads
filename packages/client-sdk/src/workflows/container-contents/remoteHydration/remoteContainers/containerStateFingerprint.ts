import type { ContainerState } from "../types";

/**
 * Immutable request-time identity for one live container state. Hydration
 * mutates ContainerState objects in place, so retaining the object reference is
 * not enough to detect a newer local or remote commit while a page is fetched.
 */
export function createContainerStateFingerprint(state: ContainerState): string {
  return JSON.stringify([state.container, state.record]);
}

/**
 * Structural identity of a container row, excluding decrypted metadata fields
 * (`name`, `icon`, `record.metadataUpdates`, cursors, and local clocks) so
 * overlapping metadata decryption during a pipelined crawl does not invalidate
 * an in-flight container listing page.
 */
export function createContainerStructuralStateFingerprint(
  state: ContainerState,
): string {
  const { container, record } = state;
  return JSON.stringify([
    container.id,
    container.organizationId,
    container.parentId,
    container.metadataDocumentId ?? null,
    container.systemSlot ?? null,
    container.effectiveAccessLevel ?? "read",
    Boolean(container.rootLaneMember),
    container.serverCreatedAt ?? null,
    container.serverUpdatedAt ?? null,
    record?.documentId ?? null,
    record?.accessEpoch ?? null,
    record?.accessStateHash ?? null,
  ]);
}

export function containerStateMatchesFingerprint(input: {
  currentState: ContainerState | undefined;
  expectedFingerprint: string | undefined;
}): boolean {
  return (
    (input.currentState
      ? createContainerStateFingerprint(input.currentState)
      : undefined) === input.expectedFingerprint
  );
}

export function containerStructuralStateMatchesFingerprint(input: {
  currentState: ContainerState | undefined;
  expectedFingerprint: string | undefined;
  expectedStructuralFingerprint: string | undefined;
}): boolean {
  if (
    input.expectedStructuralFingerprint === undefined &&
    input.expectedFingerprint !== undefined
  ) {
    return containerStateMatchesFingerprint({
      currentState: input.currentState,
      expectedFingerprint: input.expectedFingerprint,
    });
  }
  return (
    (input.currentState
      ? createContainerStructuralStateFingerprint(input.currentState)
      : undefined) === input.expectedStructuralFingerprint
  );
}
