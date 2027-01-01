import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type { ContainerKekTarget } from "@tearleads/crypto";
import { uniqueSortedStrings as unique } from "../../../utils/array";
import { getContainerKeyEpochsById } from "./containerKekStore";
import type { StoredContainerKeyEpoch } from "./containerKekStoreRecords";
import {
  expandStrictContainerClosure,
  loadCurrentContainerManifestTargetClosure,
} from "./containerKekTargetClosure";
import {
  ContainerKekTargetError,
  type ContainerKekTargetStatus,
  siblingContainerKekError,
  staleContainerKekEpochError,
  staleContainerKekParentEdgeError,
} from "./containerKekTargetError";
import {
  type ContainerManifestBindingHistory,
  loadSameEpochContainerManifestBindingHistories,
} from "./containerManifestBindingHistory";
import type { ContainerManifestTarget } from "./containerManifestTargetState";

type ContainerKeyEpochById = Awaited<
  ReturnType<typeof getContainerKeyEpochsById>
>;

export interface ResolvedContainerKekTargetsWithPaths {
  /** `[root, ..., containerId]` for each resolved container id. */
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly targetsById: Map<string, ContainerKekTarget>;
}

function buildContainerPathsFromClosure(
  containerIds: readonly string[],
  targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>,
): Readonly<Record<string, readonly string[]>> {
  const paths: Record<string, readonly string[]> = {};
  for (const containerId of containerIds) {
    const reversed: string[] = [];
    const visited = new Set<string>();
    let current: string | null = containerId;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      reversed.push(current);
      const target = targetByContainerId.get(current);
      if (!target) break;
      current = target.parentContainerId;
    }
    paths[containerId] = reversed.reverse();
  }
  return paths;
}

export async function resolveCurrentContainerKekTargetsWithPathsMapped<
  E extends Error,
>(
  containerIds: readonly string[],
  executor: DatabaseSession,
  mapError: (
    message: string,
    status: ContainerKekTargetStatus,
    stale: boolean,
  ) => E,
  allowHistoricalParentEpochs = false,
  strictContainerIds?: ReadonlySet<string>,
): Promise<ResolvedContainerKekTargetsWithPaths> {
  try {
    return await resolveCurrentContainerKekTargetsWithPaths(
      containerIds,
      executor,
      allowHistoricalParentEpochs,
      strictContainerIds,
    );
  } catch (error) {
    if (error instanceof ContainerKekTargetError) {
      throw mapError(error.message, error.status, error.stale);
    }
    throw error;
  }
}

export async function resolveCurrentContainerKekTargetsMapped<E extends Error>(
  containerIds: readonly string[],
  executor: DatabaseSession,
  mapError: (
    message: string,
    status: ContainerKekTargetStatus,
    stale: boolean,
  ) => E,
  allowHistoricalParentEpochs = false,
): Promise<Map<string, ContainerKekTarget>> {
  const resolved = await resolveCurrentContainerKekTargetsWithPathsMapped(
    containerIds,
    executor,
    mapError,
    allowHistoricalParentEpochs,
  );
  return resolved.targetsById;
}

type ContainerKekTargetCheckMode =
  | { readonly kind: "all" }
  | { readonly kind: "scoped"; readonly closure: ReadonlySet<string> }
  | {
      readonly kind: "historical";
      readonly closure: ReadonlySet<string> | null;
    };

function isSiblingContainerTarget(
  mode: ContainerKekTargetCheckMode,
  containerId: string,
): boolean {
  if (mode.kind === "all") return false;
  if (mode.kind === "historical") {
    return mode.closure !== null && !mode.closure.has(containerId);
  }
  return !mode.closure.has(containerId);
}

function shouldEnforceParentEdgeFreshness(
  mode: ContainerKekTargetCheckMode,
  containerId: string,
): boolean {
  return (
    mode.kind === "all" ||
    (mode.kind === "scoped" && mode.closure.has(containerId))
  );
}

function getContainerKeyEpoch(
  target: ContainerManifestTarget,
  keyEpochById: ContainerKeyEpochById,
  sanitizeContainerId = false,
) {
  const keyEpoch = keyEpochById.get(target.containerKeyEpochId);
  if (!keyEpoch) {
    throw sanitizeContainerId
      ? siblingContainerKekError("Container KEK epoch is missing")
      : new ContainerKekTargetError(
          `Container KEK epoch missing for container ${target.containerId}`,
          409,
        );
  }
  if (keyEpoch.containerId !== target.containerId) {
    throw sanitizeContainerId
      ? siblingContainerKekError("Container KEK epoch is inconsistent")
      : staleContainerKekEpochError(target.containerId);
  }

  return keyEpoch;
}

function resolveContainerKekTargetCheckMode(input: {
  readonly allowHistoricalParentEpochs: boolean;
  readonly strictContainerIds?: ReadonlySet<string> | undefined;
  readonly targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>;
}): ContainerKekTargetCheckMode {
  const closure = input.strictContainerIds
    ? expandStrictContainerClosure(
        input.strictContainerIds,
        input.targetByContainerId,
      )
    : null;
  if (input.allowHistoricalParentEpochs) {
    return { kind: "historical", closure };
  }
  return closure === null ? { kind: "all" } : { kind: "scoped", closure };
}

function assertTargetParentEdgeCurrent(input: {
  readonly keyEpoch: StoredContainerKeyEpoch;
  readonly mode: ContainerKekTargetCheckMode;
  readonly target: ContainerManifestTarget;
  readonly targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>;
}): void {
  const { keyEpoch, mode, target } = input;
  const isSibling = isSiblingContainerTarget(mode, target.containerId);
  const checkStale = shouldEnforceParentEdgeFreshness(mode, target.containerId);
  if (target.parentContainerId === null) {
    // A root container's KEK epoch can never legitimately reference a parent
    // epoch, even in historical or sibling modes; sanitize only the sibling ID.
    if (keyEpoch.parentContainerKeyEpochId !== null) {
      throw isSibling
        ? siblingContainerKekError("Container KEK parent edge is inconsistent")
        : staleContainerKekParentEdgeError(target.containerId);
    }
    return;
  }

  const parentTarget = input.targetByContainerId.get(target.parentContainerId);
  if (!parentTarget) {
    throw isSibling
      ? siblingContainerKekError("Container KEK parent target is missing")
      : new ContainerKekTargetError(
          `Container KEK parent target is missing for container ${target.containerId} (parent: ${target.parentContainerId})`,
          409,
        );
  }

  // Future document/blob writes must not keep using a descendant KEK that is
  // still reachable through an older ancestor KEK. In scoped mode, unrelated
  // sibling bindings' retained wraps may sit on historical parent edges without
  // blocking this caller's write or leaking inaccessible container IDs.
  if (
    checkStale &&
    keyEpoch.parentContainerKeyEpochId !== parentTarget.containerKeyEpochId
  ) {
    throw staleContainerKekParentEdgeError(target.containerId);
  }
}

function forEachContainerTargetEpoch(
  input: {
    readonly keyEpochById: ContainerKeyEpochById;
    readonly mode: ContainerKekTargetCheckMode;
    readonly targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>;
  },
  visit: (entry: {
    readonly isSibling: boolean;
    readonly keyEpoch: StoredContainerKeyEpoch;
    readonly target: ContainerManifestTarget;
  }) => void,
): void {
  for (const target of input.targetByContainerId.values()) {
    const isSibling = isSiblingContainerTarget(input.mode, target.containerId);
    const keyEpoch = getContainerKeyEpoch(
      target,
      input.keyEpochById,
      isSibling,
    );
    visit({ isSibling, keyEpoch, target });
  }
}

function assertContainerKekParentEdgesCurrent(input: {
  readonly keyEpochById: ContainerKeyEpochById;
  readonly mode: ContainerKekTargetCheckMode;
  readonly targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>;
}): void {
  forEachContainerTargetEpoch(input, ({ keyEpoch, target }) => {
    assertTargetParentEdgeCurrent({
      keyEpoch,
      mode: input.mode,
      target,
      targetByContainerId: input.targetByContainerId,
    });
  });
}

function assertContainerKekManifestBindingsCurrent(input: {
  readonly historyByContainerId: ReadonlyMap<
    string,
    ContainerManifestBindingHistory
  >;
  readonly keyEpochById: ContainerKeyEpochById;
  readonly mode: ContainerKekTargetCheckMode;
  readonly targetByContainerId: ReadonlyMap<string, ContainerManifestTarget>;
}): void {
  forEachContainerTargetEpoch(input, ({ isSibling, keyEpoch, target }) => {
    const history = input.historyByContainerId.get(target.containerId);

    if (
      !history?.manifestHashes.has(keyEpoch.accessManifestHash) ||
      !history.manifestHashes.has(keyEpoch.createdByManifestHash) ||
      history.eventHashByManifestHash.get(keyEpoch.createdByManifestHash) !==
        keyEpoch.createdByEventHash
    ) {
      throw isSibling
        ? siblingContainerKekError("Container KEK epoch is inconsistent")
        : staleContainerKekEpochError(target.containerId);
    }
  });
}

export async function resolveCurrentContainerKekTargets(
  containerIds: readonly string[],
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
): Promise<Map<string, ContainerKekTarget>> {
  return (
    await resolveCurrentContainerKekTargetsWithPaths(
      containerIds,
      executor,
      allowHistoricalParentEpochs,
    )
  ).targetsById;
}

async function resolveCurrentContainerKekTargetsWithPaths(
  containerIds: readonly string[],
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
  strictContainerIds?: ReadonlySet<string>,
): Promise<ResolvedContainerKekTargetsWithPaths> {
  const uniqueContainerIds = unique(containerIds);

  if (uniqueContainerIds.length === 0) {
    return { containerPaths: {}, targetsById: new Map() };
  }

  const targetByContainerId = await loadCurrentContainerManifestTargetClosure({
    containerIds: uniqueContainerIds,
    executor,
    strictContainerIds,
  });
  const keyEpochById = await getContainerKeyEpochsById(
    [...targetByContainerId.values()].map(
      (target) => target.containerKeyEpochId,
    ),
    executor,
  );
  const mode = resolveContainerKekTargetCheckMode({
    allowHistoricalParentEpochs,
    strictContainerIds,
    targetByContainerId,
  });
  assertContainerKekParentEdgesCurrent({
    keyEpochById,
    mode,
    targetByContainerId,
  });
  const historyByContainerId =
    await loadSameEpochContainerManifestBindingHistories({
      executor,
      isSiblingContainer: (containerId) =>
        isSiblingContainerTarget(mode, containerId),
      targetByContainerId,
    });
  assertContainerKekManifestBindingsCurrent({
    historyByContainerId,
    keyEpochById,
    mode,
    targetByContainerId,
  });

  const targetsById = new Map(
    uniqueContainerIds.map((containerId) => {
      const target = targetByContainerId.get(containerId);
      if (!target) {
        throw new ContainerKekTargetError(
          "Container manifest head missing",
          409,
        );
      }
      const keyEpoch = getContainerKeyEpoch(target, keyEpochById);

      return [
        target.containerId,
        {
          containerId: target.containerId,
          containerManifestHash: target.containerManifestHash,
          containerKeyEpochId: keyEpoch.id,
          containerKeyEpoch: keyEpoch.keyEpoch,
        },
      ] as const;
    }),
  );
  return {
    containerPaths: buildContainerPathsFromClosure(
      uniqueContainerIds,
      targetByContainerId,
    ),
    targetsById,
  };
}
