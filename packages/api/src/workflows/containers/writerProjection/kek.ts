import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  parseUserRecipientKeyEpochId,
  verifyContainerKekState,
} from "@tearleads/crypto";
import {
  getContainerKeyEpochById,
  listContainerKeyWraps,
  toContainerKeyEpoch,
  toContainerKeyWrap,
} from "../../../access/read/containerKekStore";
import {
  loadUserDeviceStatesByHash,
  userDeviceStateRefKey,
} from "../../../access/read/userDeviceHeads";
import {
  loadContainerManifestBundleByHash,
  prefetchContainerManifestHistory,
} from "./accessPaths";
import { cachedProjectionValue } from "./context";
import {
  loadHistoricalPrincipalPoliciesForAccessPaths,
  principalPolicyCacheKey,
} from "./principalPolicies";
import { verifyStoredContainerManifest } from "./storedManifestVerification";
import {
  type ContainerKekManifestHistory,
  type ContainerKekProjection,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
} from "./types";

function containerKekStateCacheKey(input: {
  readonly manifest: VerifiedContainerAccessManifest;
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}): string {
  // KEK verification depends on the signed manifest, the parent KEK edge, and
  // the exact referenced principal policy heads. Include all three so a cache
  // hit cannot hide stale parent key material or a missing policy proof.
  const parentKey = input.parentKekState
    ? [
        input.parentKekState.containerId,
        input.parentKekState.accessManifestHash,
        input.parentKekState.containerKeyEpochId,
        input.parentKekState.keyEpochHash,
      ].join(":")
    : "root";

  return [
    input.manifest.manifestHash,
    parentKey,
    principalPolicyCacheKey({
      manifest: input.manifest,
      principalPolicies: input.principalPolicies,
    }),
  ].join("||");
}

// A manifest's event cites the ancestor heads it was committed against, which
// may no longer be on the current path nor be any manifest's pin (the parent
// advanced, or the container has since moved). The client authorizes the
// event against those cited heads, so serve them too.
function enqueueCitedHeads(
  manifest: VerifiedContainerAccessManifest,
  enqueue: (manifestHash: string | null) => void,
): void {
  for (const citedHash of manifest.event.event.dependencyManifestHashes) {
    enqueue(citedHash);
  }
}

async function loadContainerKekManifestHistory(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly currentManifest: VerifiedContainerAccessManifest;
  readonly keyEpoch: ReturnType<typeof toContainerKeyEpoch>;
  readonly wraps: readonly ContainerKeyWrap[];
  // Limit traversal to the mutated container's own manifest lineage (skip the
  // walk up to parent containers). Used by the mutation response, where the
  // client already holds the parent path and only needs this container's
  // previous-epoch manifest to verify the transition — avoiding an N+1 ancestry
  // walk inside the write transaction.
  readonly onlyCurrentContainer?: boolean;
}): Promise<ContainerKekManifestHistory> {
  const currentContainerId = input.currentManifest.state.containerId;
  const pendingHashes = new Set<string>();
  const visitedHashes = new Set([input.currentManifest.manifestHash]);
  const enqueue = (manifestHash: string | null): void => {
    if (!manifestHash || visitedHashes.has(manifestHash)) {
      return;
    }
    pendingHashes.add(manifestHash);
  };

  enqueue(input.currentManifest.manifest.previousManifestHash);
  enqueue(input.keyEpoch.accessManifestHash);
  enqueue(input.keyEpoch.createdByManifestHash);
  for (const wrap of input.wraps) {
    enqueue(wrap.wrapManifestHash);
  }
  if (!input.onlyCurrentContainer) {
    enqueueCitedHeads(input.currentManifest, enqueue);
  }

  const bundles: ContainerKekManifestHistory["bundles"] = [];
  const verified: ContainerKekManifestHistory["verified"] = [];
  // The walk reaches each container's genesis; load each lineage in bulk.
  await prefetchContainerManifestHistory(input.context, currentContainerId);
  while (pendingHashes.size > 0) {
    const next = pendingHashes.values().next();
    if (next.done) {
      break;
    }
    const manifestHash = next.value;
    pendingHashes.delete(manifestHash);
    visitedHashes.add(manifestHash);

    const bundle = await loadContainerManifestBundleByHash(
      input.context,
      manifestHash,
    );
    const verifiedManifest = await verifyStoredContainerManifest({
      bundle,
      context: input.context,
      loadBundle: (hash) =>
        loadContainerManifestBundleByHash(input.context, hash),
    });
    const isCurrentContainer =
      verifiedManifest.state.containerId === currentContainerId;
    if (!input.onlyCurrentContainer)
      await prefetchContainerManifestHistory(
        input.context,
        verifiedManifest.state.containerId,
      );
    bundles.push(bundle);
    if (isCurrentContainer) {
      verified.push(verifiedManifest);
    }
    // When limiting to the current container, only keep following the lineage
    // of manifests that belong to it, and never cross into parent containers.
    if (!input.onlyCurrentContainer || isCurrentContainer) {
      enqueue(verifiedManifest.manifest.previousManifestHash);
    }
    if (!input.onlyCurrentContainer) {
      enqueue(verifiedManifest.state.parentManifestHash);
      enqueueCitedHeads(verifiedManifest, enqueue);
    }
  }

  return { bundles, verified };
}

function collectDirectUserGrantIds(
  manifest: VerifiedContainerAccessManifest,
): string[] {
  return [
    ...new Set(
      manifest.state.directGrants
        .filter((grant) => grant.subjectType === "user")
        .map((grant) => grant.subjectId),
    ),
  ].sort();
}

function userRecipientKeyFromWrap(
  wrap: ContainerKeyWrap,
): ContainerUserRecipientKey | null {
  const parsed = parseUserRecipientKeyEpochId(wrap.recipientKeyEpochId);
  if (!parsed || parsed.userId !== wrap.recipientId) {
    return null;
  }
  return {
    userId: wrap.recipientId,
    userDeviceStateHash: parsed.userDeviceStateHash,
    userKeyEpoch: parsed.userKeyEpoch,
    recipientKeyEpochId: wrap.recipientKeyEpochId,
    recipientKeyFingerprint: wrap.recipientKeyFingerprint,
  };
}

async function loadUserRecipientKeysForContainerKek(input: {
  readonly executor: DatabaseSession;
  readonly manifest: VerifiedContainerAccessManifest;
  readonly wraps: readonly ContainerKeyWrap[];
}): Promise<ContainerUserRecipientKey[]> {
  const userIds = collectDirectUserGrantIds(input.manifest);
  if (userIds.length === 0) {
    return [];
  }

  const userIdSet = new Set(userIds);
  const keyByUserId = new Map<string, ContainerUserRecipientKey>();
  for (const wrap of input.wraps) {
    if (wrap.recipientKind !== "user" || !userIdSet.has(wrap.recipientId)) {
      continue;
    }

    if (keyByUserId.has(wrap.recipientId)) {
      throw new ContainerWriterProjectionError(
        "Container KEK user recipient key is ambiguous",
        409,
      );
    }
    const parsedKey = userRecipientKeyFromWrap(wrap);
    if (!parsedKey) {
      throw new ContainerWriterProjectionError(
        "Container KEK user recipient key is invalid",
        409,
      );
    }
    keyByUserId.set(wrap.recipientId, parsedKey);
  }

  const keys = [...keyByUserId.values()];
  // Historical user device state verification: stored wraps remain valid for
  // reads and document writes after a user's key epoch advances, until a
  // container rekey refreshes them to the newer epoch.
  const citedStates = await loadUserDeviceStatesByHash(
    input.executor,
    keys.map((key) => ({
      stateHash: key.userDeviceStateHash,
      userId: key.userId,
    })),
  );
  const userRecipientKeys: ContainerUserRecipientKey[] = [];

  for (const userId of userIds) {
    const userRecipientKey = keyByUserId.get(userId);
    if (!userRecipientKey) {
      throw new ContainerWriterProjectionError(
        "Container KEK user recipient key missing",
        409,
      );
    }
    const citedState = citedStates.get(
      userDeviceStateRefKey(
        userRecipientKey.userId,
        userRecipientKey.userDeviceStateHash,
      ),
    );
    if (
      !citedState ||
      citedState.keyEpoch !== userRecipientKey.userKeyEpoch ||
      citedState.userEncryptionKeyFingerprint !==
        userRecipientKey.recipientKeyFingerprint
    ) {
      throw new ContainerWriterProjectionError(
        "Container KEK user recipient key is stale",
        409,
      );
    }
    userRecipientKeys.push(userRecipientKey);
  }

  return userRecipientKeys;
}

export async function loadContainerKekState(
  context: ContainerWriterProjectionContext,
  manifest: VerifiedContainerAccessManifest,
  input: {
    readonly parentKekState: VerifiedContainerKekState | null;
    readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  },
): Promise<ContainerKekProjection> {
  return cachedProjectionValue(
    context.containerKekStateByCacheKey,
    containerKekStateCacheKey({
      manifest,
      parentKekState: input.parentKekState,
      principalPolicies: input.principalPolicies,
    }),
    async () =>
      loadUncachedContainerKekState(context, manifest, {
        parentKekState: input.parentKekState,
        principalPolicies: input.principalPolicies,
      }),
  );
}

async function loadUncachedContainerKekState(
  context: ContainerWriterProjectionContext,
  manifest: VerifiedContainerAccessManifest,
  input: {
    readonly parentKekState: VerifiedContainerKekState | null;
    readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  },
): Promise<ContainerKekProjection> {
  const containerKeyEpochId = manifest.state.containerKeyEpochId;
  if (!containerKeyEpochId) {
    throw new ContainerWriterProjectionError(
      "Container KEK state missing",
      409,
    );
  }

  const storedKeyEpoch =
    context.keyEpochById.get(containerKeyEpochId) ??
    (await getContainerKeyEpochById(containerKeyEpochId, context.executor));
  if (!storedKeyEpoch) {
    throw new ContainerWriterProjectionError(
      "Container KEK epoch missing",
      409,
    );
  }
  if (storedKeyEpoch.containerId !== manifest.state.containerId) {
    throw new ContainerWriterProjectionError(
      "Container KEK epoch is stale",
      409,
    );
  }

  const keyEpoch = toContainerKeyEpoch(storedKeyEpoch);
  const wraps = (
    context.keyWrapsByEpochId.get(containerKeyEpochId) ??
    (await listContainerKeyWraps(containerKeyEpochId, context.executor))
  ).map(toContainerKeyWrap);
  const containerManifestHistory = await loadContainerKekManifestHistory({
    context,
    currentManifest: manifest,
    keyEpoch,
    wraps,
  });
  const userRecipientKeys = await loadUserRecipientKeysForContainerKek({
    executor: context.executor,
    manifest,
    wraps,
  });
  // Only retained wraps need these historical grants. A cited group may have
  // been deleted since; its signed authorization evidence remains verifiable.
  const wrapManifestHashes = new Set(
    wraps.map((wrap) => wrap.wrapManifestHash),
  );
  const principalPolicies = await loadHistoricalPrincipalPoliciesForAccessPaths(
    context.executor,
    [
      containerManifestHistory.verified.filter((entry) =>
        wrapManifestHashes.has(entry.manifestHash),
      ),
    ],
    input.principalPolicies,
  );
  const verified = await verifyContainerKekState({
    allowHistoricalParentEpoch: true,
    containerManifest: manifest,
    containerManifestHistory: containerManifestHistory.verified,
    // The parent's KEK state was loaded in this context first, and its history
    // walk verified the parent's whole lineage and every head it cites: the
    // evidence a historical parent pin resolves against.
    parentManifestHistory: [...context.verifiedManifestByHash.values()],
    keyEpoch,
    parentKekState: input.parentKekState,
    principalPolicies,
    userRecipientKeys,
    wraps,
  });

  if (!verified.ok) {
    throw new ContainerWriterProjectionError(verified.error.message, 409);
  }

  return {
    manifestHistory: containerManifestHistory.bundles,
    state: verified.value,
  };
}
