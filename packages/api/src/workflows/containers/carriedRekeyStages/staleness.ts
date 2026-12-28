import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  CarriedRekeyStageDeviceHeadRef,
  CarriedRekeyStagePolicyRef,
  CarriedRekeyStageTargetKind,
} from "@tearleads/api-shared/schema";
import { getCurrentAccessManifestHeads } from "../../../access/read/accessManifestStore";
import { getCurrentContainerKeyEpochPins } from "../../../access/read/containerKekStore";
import {
  getCurrentPrincipalStates,
  type StoredPrincipalState,
} from "../../../access/read/principalStateStore";
import { loadCurrentUserDeviceHeads } from "../../../access/read/userDeviceHeads";

export interface StagedCarriedRekeyEntryMetadata {
  readonly containerId: string;
  readonly expectedKeyEpochId: string;
  readonly expectedManifestHash: string;
  readonly expectedParentContainerId: string;
  readonly expectedParentKeyEpochId: string;
  readonly expectedParentManifestHash: string;
  readonly expectedPreviousManifestHash: string;
  readonly referencedDeviceHeads: readonly CarriedRekeyStageDeviceHeadRef[];
  readonly referencedPolicyRefs: readonly CarriedRekeyStagePolicyRef[];
  readonly seqIndex: number;
}

export interface StagedCarriedRekeyStageHeader {
  readonly expectedContainerIds: readonly string[];
  readonly expiresAt: Date;
  readonly id: string;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly targetContainerId: string | null;
  readonly targetKind: CarriedRekeyStageTargetKind;
  readonly targetPrincipalId: string | null;
}

export interface CommittingParentHead {
  readonly keyEpochId: string;
  readonly manifestHash: string;
  readonly parentContainerId?: string | null | undefined;
}

function principalKey(
  principalType: "group" | "organization",
  principalId: string,
): string {
  return `${principalType}:${principalId}`;
}

async function loadReferencedPrincipalStates(
  executor: DatabaseSession,
  entries: readonly StagedCarriedRekeyEntryMetadata[],
): Promise<Map<string, StoredPrincipalState>> {
  const groupIds = new Set<string>();
  const organizationIds = new Set<string>();
  for (const entry of entries) {
    for (const ref of entry.referencedPolicyRefs) {
      if (ref.principalType === "group") {
        groupIds.add(ref.principalId);
      } else {
        organizationIds.add(ref.principalId);
      }
    }
  }
  const statesByKey = new Map<string, StoredPrincipalState>();
  if (groupIds.size > 0) {
    const groupStates = await getCurrentPrincipalStates(
      "group",
      [...groupIds],
      executor,
    );
    for (const state of groupStates.values()) {
      statesByKey.set(principalKey("group", state.principalId), state);
    }
  }
  if (organizationIds.size > 0) {
    const orgStates = await getCurrentPrincipalStates(
      "organization",
      [...organizationIds],
      executor,
    );
    for (const state of orgStates.values()) {
      statesByKey.set(principalKey("organization", state.principalId), state);
    }
  }
  return statesByKey;
}

function isPolicyRefStale(input: {
  readonly mode: "inspect" | "promote";
  readonly ref: CarriedRekeyStagePolicyRef;
  readonly stage: StagedCarriedRekeyStageHeader;
  readonly state: StoredPrincipalState | undefined;
}): boolean {
  const { mode, ref, stage, state } = input;
  if (!state) {
    return true;
  }
  // Before a group policy commit lands, staged entries cite the committing
  // group's successor version (`current + 1`); if another admin concurrently
  // advanced that group, `current + 1` moves past the cited version.
  if (
    mode === "inspect" &&
    stage.targetKind === "principal_policy" &&
    ref.principalType === "group" &&
    ref.principalId === stage.targetPrincipalId
  ) {
    return ref.version !== state.version + 1;
  }
  return state.version !== ref.version || state.stateHash !== ref.stateHash;
}

function collectStalenessReadTargets(input: {
  readonly committingParents?:
    | ReadonlyMap<string, CommittingParentHead>
    | undefined;
  readonly entryByContainerId: ReadonlyMap<
    string,
    StagedCarriedRekeyEntryMetadata
  >;
  readonly mode: "inspect" | "promote";
  readonly orderedEntries: readonly StagedCarriedRekeyEntryMetadata[];
}) {
  const liveParentIdsToCheck = new Set<string>();
  const containerIdsToRead = new Set<string>();
  const userIdsToRead = new Set<string>();
  for (const entry of input.orderedEntries) {
    containerIdsToRead.add(entry.containerId);
    for (const deviceHead of entry.referencedDeviceHeads) {
      userIdsToRead.add(deviceHead.userId);
    }
    if (
      input.mode === "promote" &&
      !input.entryByContainerId.has(entry.expectedParentContainerId) &&
      !input.committingParents?.has(entry.expectedParentContainerId)
    ) {
      liveParentIdsToCheck.add(entry.expectedParentContainerId);
      containerIdsToRead.add(entry.expectedParentContainerId);
    }
  }
  return { containerIdsToRead, liveParentIdsToCheck, userIdsToRead };
}

function hasStaleCommittingAncestor(
  committingParents: ReadonlyMap<string, CommittingParentHead>,
  parentContainerId: string | null | undefined,
  staleIds: ReadonlySet<string>,
): boolean {
  let walkParentId = parentContainerId ?? null;
  const visited = new Set<string>();
  while (walkParentId !== null && !visited.has(walkParentId)) {
    visited.add(walkParentId);
    if (staleIds.has(walkParentId)) {
      return true;
    }
    walkParentId =
      committingParents.get(walkParentId)?.parentContainerId ?? null;
  }
  return false;
}

function isParentChainStale(input: {
  readonly committingParents?:
    | ReadonlyMap<string, CommittingParentHead>
    | undefined;
  readonly containerHeads: ReadonlyMap<
    string,
    { readonly manifestHash: string; readonly organizationId: string }
  >;
  readonly entry: StagedCarriedRekeyEntryMetadata;
  readonly entryByContainerId: ReadonlyMap<
    string,
    StagedCarriedRekeyEntryMetadata
  >;
  readonly mode: "inspect" | "promote";
  readonly parentKekPins: ReadonlyMap<string, { readonly id: string }>;
  readonly stage: StagedCarriedRekeyStageHeader;
  readonly staleIds: ReadonlySet<string>;
}): boolean {
  const { committingParents, entry, entryByContainerId, mode, staleIds } =
    input;
  const stagedParent = entryByContainerId.get(entry.expectedParentContainerId);
  if (stagedParent) {
    return (
      stagedParent.seqIndex >= entry.seqIndex ||
      staleIds.has(stagedParent.containerId) ||
      entry.expectedParentManifestHash !== stagedParent.expectedManifestHash ||
      entry.expectedParentKeyEpochId !== stagedParent.expectedKeyEpochId
    );
  }
  if (mode !== "promote") {
    return false;
  }
  const committingParent = committingParents?.get(
    entry.expectedParentContainerId,
  );
  if (committingParent && committingParents) {
    return (
      hasStaleCommittingAncestor(
        committingParents,
        committingParent.parentContainerId,
        staleIds,
      ) ||
      entry.expectedParentManifestHash !== committingParent.manifestHash ||
      entry.expectedParentKeyEpochId !== committingParent.keyEpochId
    );
  }
  const liveParentHead = input.containerHeads.get(
    entry.expectedParentContainerId,
  );
  const liveParentPin = input.parentKekPins.get(
    entry.expectedParentContainerId,
  );
  return (
    !liveParentHead ||
    liveParentHead.organizationId !== input.stage.organizationId ||
    liveParentHead.manifestHash !== entry.expectedParentManifestHash ||
    !liveParentPin ||
    liveParentPin.id !== entry.expectedParentKeyEpochId
  );
}

function isDirectEntryStale(input: {
  readonly containerHeads: ReadonlyMap<
    string,
    { readonly manifestHash: string; readonly organizationId: string }
  >;
  readonly entry: StagedCarriedRekeyEntryMetadata;
  readonly mode: "inspect" | "promote";
  readonly principalStates: ReadonlyMap<string, StoredPrincipalState>;
  readonly stage: StagedCarriedRekeyStageHeader;
  readonly userDeviceHeads: ReadonlyMap<string, { readonly keyEpoch: number }>;
}): boolean {
  const { entry, mode, stage } = input;
  const liveHead = input.containerHeads.get(entry.containerId);
  if (
    !liveHead ||
    liveHead.organizationId !== stage.organizationId ||
    liveHead.manifestHash !== entry.expectedPreviousManifestHash
  ) {
    return true;
  }
  if (
    entry.referencedPolicyRefs.some((ref) =>
      isPolicyRefStale({
        mode,
        ref,
        stage,
        state: input.principalStates.get(
          principalKey(ref.principalType, ref.principalId),
        ),
      }),
    )
  ) {
    return true;
  }
  return entry.referencedDeviceHeads.some((ref) => {
    const head = input.userDeviceHeads.get(ref.userId);
    return !head || head.keyEpoch !== ref.version;
  });
}

/**
 * Evaluates staleness for every staged entry in parent-first order without
 * loading any `mutation_request` JSONB payloads.
 *
 * Covers:
 * - Direct container manifest head advances (`access_manifest_heads`).
 * - Cited principal policy head advances (`principal_states`).
 * - Cited user key-epoch advances (`user_device_states`).
 * - Speculative parent-chain mismatches and cascading staleness when an
 *   earlier staged parent is stale or re-signed.
 * - At promotion time (`mode === "promote"`), checks top-level parent
 *   citations against `committingParents` (the newly minted primary rotation or
 *   rematerialized parents) or committed DB ancestor heads/epochs.
 */
export async function computeStaleStageContainerIds(input: {
  readonly committingParents?:
    | ReadonlyMap<string, CommittingParentHead>
    | undefined;
  readonly entries: readonly StagedCarriedRekeyEntryMetadata[];
  readonly executor: DatabaseSession;
  readonly mode: "inspect" | "promote";
  readonly stage: StagedCarriedRekeyStageHeader;
}): Promise<string[]> {
  const { committingParents, entries, executor, mode, stage } = input;
  if (entries.length === 0) {
    return [];
  }

  const orderedEntries = [...entries].sort(
    (left, right) => left.seqIndex - right.seqIndex,
  );
  const entryByContainerId = new Map(
    orderedEntries.map((entry) => [entry.containerId, entry] as const),
  );
  const { containerIdsToRead, liveParentIdsToCheck, userIdsToRead } =
    collectStalenessReadTargets({
      committingParents,
      entryByContainerId,
      mode,
      orderedEntries,
    });

  const [containerHeads, parentKekPins, principalStates, userDeviceHeads] =
    await Promise.all([
      getCurrentAccessManifestHeads(
        "container",
        [...containerIdsToRead],
        executor,
      ),
      liveParentIdsToCheck.size > 0
        ? getCurrentContainerKeyEpochPins([...liveParentIdsToCheck], executor)
        : Promise.resolve(new Map()),
      loadReferencedPrincipalStates(executor, orderedEntries),
      loadCurrentUserDeviceHeads(executor, [...userIdsToRead]),
    ]);

  const staleIds = new Set<string>();
  for (const entry of orderedEntries) {
    if (
      isDirectEntryStale({
        containerHeads,
        entry,
        mode,
        principalStates,
        stage,
        userDeviceHeads,
      }) ||
      isParentChainStale({
        committingParents,
        containerHeads,
        entry,
        entryByContainerId,
        mode,
        parentKekPins,
        stage,
        staleIds,
      })
    ) {
      staleIds.add(entry.containerId);
    }
  }

  return stage.expectedContainerIds.filter((containerId) =>
    staleIds.has(containerId),
  );
}
