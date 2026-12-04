import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type {
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  assertSealedContainerKekKeyringLength,
  computeContainerKekKeyringHash,
  computeContainerKekPredecessorBridgeHash,
  MAX_CONTAINER_KEY_EPOCH,
  normalizeContainerAccessEventBody,
  verifyContainerKekState,
} from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  getContainerKeyEpochKeyring,
  getCurrentContainerKeyEpoch,
  MAX_SAME_EPOCH_MANIFEST_HISTORY,
} from "../../../../access/read/containerKekStore";
import {
  loadCurrentUserDeviceHeads,
  loadUserDeviceStatesByHash,
  lockUserDeviceChainsShared,
  type StoredUserDeviceStateRef,
  userDeviceStateRefKey,
} from "../../../../access/read/userDeviceHeads";
import { ContainerMutationError, mutationStateStale } from "../errors";
import {
  readContainerKekKeyring,
  readContainerKekPredecessorBridge,
  readContainerKeyEpoch,
  readContainerKeyWraps,
  userRecipientKeysFromRequest,
} from "./containerKekRecords";
import { assertParentKekStateCurrent } from "./parentKekState";

interface VerifyContainerKekFromRequestArtifacts {
  readonly parentManifestHistory: readonly VerifiedContainerAccessManifest[];
  readonly containerManifestHistory?:
    | readonly VerifiedContainerAccessManifest[]
    | undefined;
  /** The head this mutation extends; null for a create. */
  readonly previousManifest?: VerifiedContainerAccessManifest | null;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}

export interface VerifiedContainerKekMutationState {
  readonly keyring: ContainerKekKeyring | null;
  readonly predecessorBridge: ContainerKekPredecessorBridge | null;
  readonly verifiedState: VerifiedContainerKekState;
}

interface VerifiedRotationArtifacts {
  readonly keyring: ContainerKekKeyring | null;
  readonly predecessorBridge: ContainerKekPredecessorBridge | null;
}

function requestedPredecessorBridge(
  request: ContainerMutationRequest,
): ContainerKekPredecessorBridge | null {
  return request.predecessorBridge === null
    ? null
    : readContainerKekPredecessorBridge(
        request.predecessorBridge,
        "predecessorBridge",
      );
}

function requestedKeyring(
  request: ContainerMutationRequest,
): ContainerKekKeyring | null {
  return request.keyring === null
    ? null
    : readContainerKekKeyring(request.keyring, "keyring");
}

function assertRotationKeyringShape(
  keyring: ContainerKekKeyring | null,
  keyEpoch: ContainerKeyEpoch,
  containerId: string,
): asserts keyring is ContainerKekKeyring {
  if (
    keyring === null ||
    keyring.containerId !== containerId ||
    keyring.containerKeyEpochId !== keyEpoch.id
  ) {
    throw new ContainerMutationError(
      "Container KEK rotation requires a keyring sealed to its new epoch",
      409,
    );
  }
  try {
    // The exact-length equality: the sealed blob for epoch n has one valid
    // ciphertext length, so over- and under-length payloads reject before
    // any of them can be stored.
    assertSealedContainerKekKeyringLength(keyring, keyEpoch.keyEpoch);
  } catch {
    throw new ContainerMutationError(
      "Container KEK keyring length does not match its key epoch",
      409,
    );
  }
}

function verifyInitialEpochArtifacts(input: {
  readonly bridge: ContainerKekPredecessorBridge | null;
  readonly keyEpoch: ContainerKeyEpoch;
  readonly keyring: ContainerKekKeyring | null;
  readonly manifest: VerifiedContainerAccessManifest;
}): VerifiedRotationArtifacts {
  if (
    input.manifest.event.event.eventType !== "container.create" ||
    input.keyEpoch.keyEpoch !== 1
  ) {
    throw new ContainerMutationError(
      "Initial container KEK epoch is invalid",
      409,
    );
  }
  if (input.bridge !== null || input.keyring !== null) {
    throw new ContainerMutationError(
      "Initial container KEK epoch cannot have rotation artifacts",
      409,
    );
  }
  return { keyring: null, predecessorBridge: null };
}

function assertRotationEpochAdvance(
  keyEpoch: ContainerKeyEpoch,
  currentKeyEpoch: number,
): void {
  if (keyEpoch.keyEpoch <= currentKeyEpoch) {
    throw mutationStateStale("Container KEK epoch is stale");
  }
  if (keyEpoch.keyEpoch > currentKeyEpoch + 1) {
    throw new ContainerMutationError(
      "Container KEK rotation must advance by exactly one epoch",
      409,
    );
  }
}

async function assertRotationEventCommitments(input: {
  readonly bridge: ContainerKekPredecessorBridge;
  readonly keyring: ContainerKekKeyring;
  readonly manifest: VerifiedContainerAccessManifest;
}): Promise<void> {
  const eventBody = normalizeContainerAccessEventBody(
    input.manifest.event.body,
  );
  if (
    (eventBody.eventType !== "container.move" &&
      eventBody.eventType !== "container.rekey" &&
      eventBody.eventType !== "container.revoke") ||
    eventBody.predecessorBridgeHash !==
      (await computeContainerKekPredecessorBridgeHash(input.bridge))
  ) {
    throw new ContainerMutationError(
      "Container KEK predecessor bridge does not match its signed event",
      409,
    );
  }
  if (
    eventBody.keyringHash !==
    (await computeContainerKekKeyringHash(input.keyring))
  ) {
    throw new ContainerMutationError(
      "Container KEK keyring does not match its signed event",
      409,
    );
  }
}

async function verifyRotationArtifacts(input: {
  readonly executor: DatabaseTransaction;
  readonly keyEpoch: ContainerKeyEpoch;
  readonly manifest: VerifiedContainerAccessManifest;
  readonly request: ContainerMutationRequest;
}): Promise<VerifiedRotationArtifacts> {
  const { executor, keyEpoch, manifest, request } = input;
  const bridge = requestedPredecessorBridge(request);
  const keyring = requestedKeyring(request);
  const currentEpoch = await getCurrentContainerKeyEpoch(
    manifest.state.containerId,
    executor,
  );

  if (!currentEpoch) {
    return verifyInitialEpochArtifacts({ bridge, keyEpoch, keyring, manifest });
  }

  if (keyEpoch.id === currentEpoch.id) {
    const eventType = manifest.event.event.eventType;
    if (
      eventType === "container.move" ||
      eventType === "container.rekey" ||
      eventType === "container.revoke"
    ) {
      throw new ContainerMutationError(
        `${eventType} must rotate the container KEK epoch`,
        409,
      );
    }
    if (keyEpoch.keyEpoch !== currentEpoch.keyEpoch) {
      throw mutationStateStale("Container KEK epoch is stale");
    }
    if (bridge !== null || keyring !== null) {
      throw new ContainerMutationError(
        "An unchanged container KEK cannot replace its rotation artifacts",
        409,
      );
    }
    // Epoch lookups omit the keyring blob, so re-read the stored artifact
    // this unchanged epoch keeps.
    return {
      keyring: await getContainerKeyEpochKeyring(currentEpoch.id, executor),
      predecessorBridge: currentEpoch.predecessorBridge,
    };
  }

  // Applied only once this is identified as a NEW rotation, so an unchanged
  // mutation on preexisting above-cap data is never rejected by the backstop.
  if (keyEpoch.keyEpoch > MAX_CONTAINER_KEY_EPOCH) {
    // Runaway-rotation backstop, unreachable by legitimate use. Clients must
    // not retry this from the outbox.
    throw new ContainerMutationError(
      "Container KEK rotation limit reached",
      409,
    );
  }

  assertRotationEpochAdvance(keyEpoch, currentEpoch.keyEpoch);

  if (
    bridge === null ||
    bridge.containerId !== manifest.state.containerId ||
    bridge.predecessorContainerKeyEpochId !== currentEpoch.id ||
    bridge.successorContainerKeyEpochId !== keyEpoch.id
  ) {
    throw new ContainerMutationError(
      "Container KEK rotation requires its immediate predecessor bridge",
      409,
    );
  }
  assertRotationKeyringShape(keyring, keyEpoch, manifest.state.containerId);
  await assertRotationEventCommitments({ bridge, keyring, manifest });

  return { keyring, predecessorBridge: bridge };
}

function extractGrantedUserId(
  manifest: VerifiedContainerAccessManifest,
): string | null {
  if (manifest.event.event.eventType !== "container.grant") return null;
  const body = normalizeContainerAccessEventBody(manifest.event.body);
  return body.eventType === "container.grant" &&
    body.grant.subjectType === "user"
    ? body.grant.subjectId
    : null;
}

function isCarriedUnchangedRecipientKey(input: {
  readonly eventType: string;
  readonly grantedUserId: string | null;
  readonly key: ContainerUserRecipientKey;
  readonly previousRef:
    | {
        readonly userDeviceStateHash: string;
        readonly userKeyEpoch: number;
        readonly keyFingerprint: string;
      }
    | undefined;
}): boolean {
  const { eventType, grantedUserId, key, previousRef } = input;
  // Rotating events (create, rekey, revoke, move) mint a fresh container KEK
  // and must wrap every retained direct-user recipient to their current user
  // key epoch so removed devices cannot unwrap newly minted KEKs.
  return (
    (eventType === "container.grant" || eventType === "container.recite") &&
    grantedUserId !== key.userId &&
    previousRef !== undefined &&
    previousRef.userDeviceStateHash === key.userDeviceStateHash &&
    previousRef.userKeyEpoch === key.userKeyEpoch &&
    previousRef.keyFingerprint === key.recipientKeyFingerprint
  );
}

async function loadNonHeadCitedUserDeviceStates(
  executor: DatabaseTransaction,
  userRecipientKeys: readonly ContainerUserRecipientKey[],
  currentHeads: ReadonlyMap<
    string,
    {
      readonly stateHash: string;
      readonly keyEpoch: number;
      readonly userEncryptionKeyFingerprint: string;
    }
  >,
): Promise<Map<string, StoredUserDeviceStateRef>> {
  const nonHeadCitations = userRecipientKeys
    .filter((key) => {
      const head = currentHeads.get(key.userId);
      return !head || head.stateHash !== key.userDeviceStateHash;
    })
    .map((key) => ({
      stateHash: key.userDeviceStateHash,
      userId: key.userId,
    }));
  return nonHeadCitations.length > 0
    ? loadUserDeviceStatesByHash(executor, nonHeadCitations)
    : new Map<string, StoredUserDeviceStateRef>();
}

async function assertUserRecipientKeysCurrent(
  executor: DatabaseTransaction,
  userRecipientKeys: readonly ContainerUserRecipientKey[],
  manifest: VerifiedContainerAccessManifest,
  previousManifest: VerifiedContainerAccessManifest | null,
): Promise<void> {
  if (userRecipientKeys.length === 0) {
    return;
  }

  const userIds = [...new Set(userRecipientKeys.map((key) => key.userId))];
  await lockUserDeviceChainsShared(executor, userIds);
  const currentHeads = await loadCurrentUserDeviceHeads(executor, userIds);
  const citedStates = await loadNonHeadCitedUserDeviceStates(
    executor,
    userRecipientKeys,
    currentHeads,
  );
  const eventType = manifest.event.event.eventType;
  const previousRefsByUserId = new Map(
    (previousManifest?.state.referencedUserDeviceHeads ?? []).map((head) => [
      head.userId,
      head,
    ]),
  );
  const grantedUserId = extractGrantedUserId(manifest);

  for (const key of userRecipientKeys) {
    const currentHead = currentHeads.get(key.userId);
    if (!currentHead) {
      throw new ContainerMutationError(
        "Recipient user device state not found",
        409,
      );
    }

    const citedState =
      currentHead.stateHash === key.userDeviceStateHash
        ? currentHead
        : citedStates.get(
            userDeviceStateRefKey(key.userId, key.userDeviceStateHash),
          );
    if (
      !citedState ||
      citedState.keyEpoch !== key.userKeyEpoch ||
      citedState.userEncryptionKeyFingerprint !== key.recipientKeyFingerprint
    ) {
      throw mutationStateStale("Recipient user key fingerprint is stale");
    }

    if (
      isCarriedUnchangedRecipientKey({
        eventType,
        grantedUserId,
        key,
        previousRef: previousRefsByUserId.get(key.userId),
      })
    ) {
      continue;
    }

    if (
      currentHead.keyEpoch !== key.userKeyEpoch ||
      currentHead.userEncryptionKeyFingerprint !== key.recipientKeyFingerprint
    ) {
      throw mutationStateStale("Recipient user key fingerprint is stale");
    }
  }
}

export async function verifyContainerKekFromRequest(
  executor: DatabaseTransaction,
  request: ContainerMutationRequest,
  manifest: VerifiedContainerAccessManifest,
  artifacts: VerifyContainerKekFromRequestArtifacts,
): Promise<VerifiedContainerKekMutationState> {
  const userRecipientKeys = userRecipientKeysFromRequest(request);
  const parentKekState = request.parentKekRef ?? null;

  await assertUserRecipientKeysCurrent(
    executor,
    userRecipientKeys,
    manifest,
    artifacts.previousManifest ?? null,
  );
  await assertParentKekStateCurrent(
    executor,
    manifest,
    parentKekState,
    artifacts.previousManifest ?? null,
  );

  const keyEpoch: ContainerKeyEpoch = readContainerKeyEpoch(
    request.keyEpoch,
    "keyEpoch",
  );
  const wraps: ContainerKeyWrap[] = readContainerKeyWraps(
    request.wraps,
    "wraps",
  );
  const rotationArtifacts = await verifyRotationArtifacts({
    executor,
    keyEpoch,
    manifest,
    request,
  });
  const result = await verifyContainerKekState({
    parentManifestHistory: artifacts.parentManifestHistory,
    containerManifest: manifest,
    keyEpoch,
    parentKekState,
    principalPolicies: artifacts.principalPolicies,
    userRecipientKeys,
    wraps,
    ...(artifacts.containerManifestHistory !== undefined
      ? { containerManifestHistory: artifacts.containerManifestHistory }
      : {}),
  });

  if (!result.ok) {
    throw result.error;
  }

  // Every container transition increments `state.epoch` by 1 within the same
  // KEK epoch, so `manifest.state.epoch - creatingManifest.state.epoch` is the
  // exact recursive-CTE depth readers will walk for `containerManifestBindingHistory`.
  // Reject unrotated mutations that would push depth to MAX_SAME_EPOCH_MANIFEST_HISTORY
  // so children cannot become wedged behind a non-stale 409; rekeying starts at depth 0.
  if (
    manifest.event.event.eventType !== "container.create" &&
    manifest.manifestHash !== keyEpoch.createdByManifestHash
  ) {
    const creatingManifest = (artifacts.containerManifestHistory ?? []).find(
      (entry) => entry.manifestHash === keyEpoch.createdByManifestHash,
    );
    if (
      creatingManifest &&
      manifest.state.epoch - creatingManifest.state.epoch >=
        MAX_SAME_EPOCH_MANIFEST_HISTORY
    ) {
      throw new ContainerMutationError(
        "Container same-epoch manifest history limit reached; rekey required",
        409,
      );
    }
  }

  return { ...rotationArtifacts, verifiedState: result.value };
}
