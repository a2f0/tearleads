import type {
  ContainerAccessManifestState,
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerMoveAccessEventBody,
  ReferencedUserDeviceHead,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  computeContainerKekKeyringHash,
  computeContainerKekPredecessorBridgeHash,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
} from "@tearleads/crypto";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  buildContainerCreateKeyEpoch,
  signContainerMutationEvent,
} from "../../../../data/containers/shared/events";
import {
  type getTargetContainerContext,
  readContainerState,
} from "../../../../data/containers/shared/projection";
import type {
  ContainerMovePlan,
  ContainerMutationAuthor,
} from "../../../../data/containers/shared/types";
import type { ProjectionUserKeyResolver } from "../../../../data/keyingProjectionVerification";
import type { SignedRotationTarget } from "../rotation/rotationContext";
import { collectRotationReferencedUserDeviceHeads } from "../rotation/rotationWraps";
import { buildContainerRotationArtifacts } from "./moveRotation";

async function deriveContainerMoveManifest(input: {
  containerKeyEpochId: string;
  containerKeyPublicKey: string | null;
  destinationParent: ContainerWriterProjectionResponse["path"][number];
  eventHash: string;
  previousManifest: ContainerWriterProjectionResponse["path"][number];
  referencedUserDeviceHeads: ReferencedUserDeviceHead[];
}): Promise<Pick<ContainerMovePlan, "manifest" | "manifestHash" | "state">> {
  const previousState = readContainerState(input.previousManifest);
  const destinationState = readContainerState(input.destinationParent);
  const state: ContainerAccessManifestState = {
    ...previousState,
    epoch: previousState.epoch + 1,
    previousManifestHash: input.previousManifest.manifestHash,
    eventHash: input.eventHash,
    parentContainerId: destinationState.containerId,
    parentManifestHash: input.destinationParent.manifestHash,
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyPublicKey: input.containerKeyPublicKey,
    referencedUserDeviceHeads: input.referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);

  return {
    manifest,
    manifestHash: await computeAccessManifestHash(manifest),
    state,
  };
}

async function buildContainerMoveEventBody(input: {
  containerKeyEpochId: string;
  containerKeyPublicKey: string | null;
  keyring: ContainerKekKeyring;
  parentContainerId: string;
  parentManifestHash: string;
  predecessorBridge: ContainerKekPredecessorBridge;
  referencedUserDeviceHeads: ReferencedUserDeviceHead[];
}): Promise<ContainerMoveAccessEventBody> {
  return {
    eventType: "container.move",
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyPublicKey: input.containerKeyPublicKey,
    keyringHash: await computeContainerKekKeyringHash(input.keyring),
    predecessorBridgeHash: await computeContainerKekPredecessorBridgeHash(
      input.predecessorBridge,
    ),
    referencedUserDeviceHeads: input.referencedUserDeviceHeads,
  };
}

interface MoveSigningContext {
  author: ContainerMutationAuthor;
  dependencyManifestHashes: readonly string[];
  eventId: string | undefined;
  signedAt: string | undefined;
}

function signContainerMoveEvent(input: {
  body: ContainerMoveAccessEventBody;
  containerId: string;
  signing: MoveSigningContext;
  source: ReturnType<typeof getTargetContainerContext>;
}) {
  return signContainerMutationEvent({
    author: input.signing.author,
    body: input.body,
    containerId: input.containerId,
    dependencyManifestHashes: input.signing.dependencyManifestHashes,
    eventId: input.signing.eventId ?? crypto.randomUUID(),
    previousManifestHash: input.source.manifest.manifestHash,
    signedAt: input.signing.signedAt ?? new Date().toISOString(),
  });
}

function buildMoveKeyEpoch(input: {
  containerKeyEpochId: string;
  destinationParent: ReturnType<typeof getTargetContainerContext>;
  eventHash: string;
  manifestHash: string;
  source: ReturnType<typeof getTargetContainerContext>;
}) {
  return buildContainerCreateKeyEpoch({
    containerId: readContainerState(input.source.manifest).containerId,
    containerKeyEpochId: input.containerKeyEpochId,
    eventHash: input.eventHash,
    keyEpoch: input.source.kek.containerKeyEpoch + 1,
    manifestHash: input.manifestHash,
    parentContainerKeyEpochId: input.destinationParent.kek.containerKeyEpochId,
  });
}

export async function buildMoveRotationWithBody(input: {
  destinationParent: ReturnType<typeof getTargetContainerContext>;
  destinationState: ContainerAccessManifestState;
  override: string | undefined;
  predecessorContainerKey: Uint8Array;
  previousState: ContainerAccessManifestState;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  source: SignedRotationTarget;
}) {
  const referencedUserDeviceHeads =
    await collectRotationReferencedUserDeviceHeads({
      directGrants: input.previousState.directGrants,
      operationLabel: "Container move",
      resolveUserKey: input.resolveProjectionUserKey,
    });
  const rotation = await buildContainerRotationArtifacts({
    containerId: input.previousState.containerId,
    currentKek: input.source.kek,
    currentKeyMaterial: input.predecessorContainerKey,
    keyEpoch: input.source.kek.containerKeyEpoch + 1,
    override: input.override,
    signedEpochIds: input.source.signedEpochIds,
  });
  const body = await buildContainerMoveEventBody({
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: input.previousState.containerId,
      keyMaterial: rotation.containerKey,
    }),
    containerKeyEpochId: rotation.containerKeyEpochId,
    keyring: rotation.keyring,
    parentContainerId: input.destinationState.containerId,
    parentManifestHash: input.destinationParent.manifest.manifestHash,
    predecessorBridge: rotation.predecessorBridge,
    referencedUserDeviceHeads,
  });
  return { ...rotation, body };
}

export async function deriveMoveManifestArtifacts(input: {
  body: ContainerMoveAccessEventBody;
  containerKeyEpochId: string;
  destinationParent: ReturnType<typeof getTargetContainerContext>;
  previousState: ContainerAccessManifestState;
  signing: MoveSigningContext;
  source: ReturnType<typeof getTargetContainerContext>;
}) {
  const { event, eventHash } = await signContainerMoveEvent({
    body: input.body,
    containerId: input.previousState.containerId,
    signing: input.signing,
    source: input.source,
  });
  const { manifest, manifestHash, state } = await deriveContainerMoveManifest({
    containerKeyPublicKey: input.body.containerKeyPublicKey,
    containerKeyEpochId: input.containerKeyEpochId,
    destinationParent: input.destinationParent.manifest,
    eventHash,
    previousManifest: input.source.manifest,
    referencedUserDeviceHeads: input.body.referencedUserDeviceHeads,
  });
  const keyEpoch = buildMoveKeyEpoch({
    containerKeyEpochId: input.containerKeyEpochId,
    destinationParent: input.destinationParent,
    eventHash,
    manifestHash,
    source: input.source,
  });
  return { event, eventHash, keyEpoch, manifest, manifestHash, state };
}
