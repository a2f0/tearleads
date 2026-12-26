import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import type {
  ContainerAccessEventBody,
  ContainerAccessLevel,
  ContainerAccessManifestState,
  ContainerCreateAccessEventBody,
  ContainerDirectGrant,
  ContainerGrantAccessEventBody,
  ContainerMoveAccessEventBody,
  ContainerRekeyAccessEventBody,
  ReferencedUserDeviceHead,
  VerifiedContainerAccessManifest,
  VerifiedPrincipalPolicy,
} from "../index";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  verifyContainerAccessManifest,
} from "../index";
import {
  createContainerManifestFixture,
  KEYRING_HASH,
  PREDECESSOR_BRIDGE_HASH,
} from "./containerAccess.testFixtures";

export type SigningFixture = ReturnType<typeof generateSigningSeedAndKeyPair>;

export function userGrant(
  subjectId: string,
  accessLevel: ContainerAccessLevel = "admin",
): ContainerDirectGrant {
  return { subjectType: "user", subjectId, accessLevel };
}

export async function createSingleUserContainerFixture(input: {
  readonly containerId: string;
  readonly userId: string;
  readonly accessLevel: ContainerAccessLevel;
  readonly containerKeyEpochId?: string | null;
  readonly extraGrants?: readonly ContainerDirectGrant[];
  readonly parent?: VerifiedContainerAccessManifest;
  readonly referencedPrincipalHeads?: ContainerAccessManifestState["referencedPrincipalHeads"];
  readonly signer?: SigningFixture;
  readonly signerUserId?: string;
  readonly systemSlot?: string | null;
}): Promise<{
  readonly container: VerifiedContainerAccessManifest;
  readonly signer: SigningFixture;
}> {
  const signer = input.signer ?? generateSigningSeedAndKeyPair();
  const container = await createContainerManifestFixture({
    containerId: input.containerId,
    directGrants: [
      userGrant(input.userId, input.accessLevel),
      ...(input.extraGrants ?? []),
    ],
    parentContainerId: input.parent?.state.containerId ?? null,
    parentManifestHash: input.parent?.manifestHash ?? null,
    signer,
    signerUserId: input.signerUserId ?? input.userId,
    ...(input.containerKeyEpochId !== undefined
      ? { containerKeyEpochId: input.containerKeyEpochId }
      : {}),
    ...(input.referencedPrincipalHeads !== undefined
      ? { referencedPrincipalHeads: input.referencedPrincipalHeads }
      : {}),
    ...(input.systemSlot !== undefined ? { systemSlot: input.systemSlot } : {}),
  });
  return { container, signer };
}

export function createRekeyBody(
  previous: VerifiedContainerAccessManifest,
  overrides: {
    readonly containerKeyEpochId?: string;
    readonly containerKeyPublicKey?: string;
    readonly referencedPrincipalHeads?: ContainerAccessManifestState["referencedPrincipalHeads"];
  } = {},
): ContainerRekeyAccessEventBody {
  const containerKeyEpochId =
    overrides.containerKeyEpochId ?? "container-key-epoch-2";
  return {
    containerKeyPublicKey:
      overrides.containerKeyPublicKey ??
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.rekey",
    parentManifestHash: null,
    containerKeyEpochId,
    keyringHash: KEYRING_HASH,
    predecessorBridgeHash: PREDECESSOR_BRIDGE_HASH,
    referencedPrincipalHeads:
      overrides.referencedPrincipalHeads ??
      previous.state.referencedPrincipalHeads,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
}

export function createMoveBody(
  previous: VerifiedContainerAccessManifest,
  destinationParent: VerifiedContainerAccessManifest,
  overrides: {
    readonly containerKeyEpochId?: string;
    readonly containerKeyPublicKey?: string;
    readonly keyringHash?: string;
    readonly predecessorBridgeHash?: string;
  } = {},
): ContainerMoveAccessEventBody {
  const containerKeyEpochId =
    overrides.containerKeyEpochId ??
    previous.state.containerKeyEpochId ??
    "moved-key-epoch-2";
  return {
    containerKeyPublicKey:
      overrides.containerKeyPublicKey ??
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.move",
    parentContainerId: destinationParent.state.containerId,
    parentManifestHash: destinationParent.manifestHash,
    containerKeyEpochId,
    keyringHash: overrides.keyringHash ?? KEYRING_HASH,
    predecessorBridgeHash:
      overrides.predecessorBridgeHash ?? PREDECESSOR_BRIDGE_HASH,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
}

export function createGrantBody(
  previous: VerifiedContainerAccessManifest,
  grant: ContainerDirectGrant,
  referencedUserDeviceHead: ReferencedUserDeviceHead | null,
): ContainerGrantAccessEventBody {
  return {
    containerKeyPublicKey: previous.state.containerKeyPublicKey,
    eventType: "container.grant",
    containerKeyEpochId: previous.state.containerKeyEpochId,
    grant,
    referencedPrincipalHead: null,
    referencedUserDeviceHead,
  };
}

export async function verifyContainerCreateTransition(input: {
  readonly containerId: string;
  readonly organizationId: string;
  readonly body: ContainerCreateAccessEventBody;
  readonly signer: SigningFixture;
  readonly signerUserId: string;
  readonly parentContainerPath: readonly VerifiedContainerAccessManifest[];
}) {
  const event = await createVerifiedContainerAccessEvent({
    body: input.body,
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    signer: input.signer,
    signerUserId: input.signerUserId,
  });
  const { eventType: _eventType, ...fields } = input.body;
  const state: ContainerAccessManifestState = {
    ...fields,
    version: 1,
    containerId: input.containerId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash: event.eventHash,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const result = await verifyContainerAccessManifest({
    event,
    manifest,
    expectedManifestHash: manifestHash,
    parentContainerPath: input.parentContainerPath,
  });
  return { event, state, manifest, manifestHash, result };
}

export async function verifyContainerNextTransition(input: {
  readonly previous: VerifiedContainerAccessManifest;
  readonly body: ContainerAccessEventBody;
  readonly signer: SigningFixture;
  readonly signerUserId: string;
  readonly previousContainerPath?: readonly VerifiedContainerAccessManifest[];
  readonly destinationParentContainerPath?: readonly VerifiedContainerAccessManifest[];
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
  readonly authorizationMembership?: "current" | "referenced";
  readonly stateOverrides?: Partial<ContainerAccessManifestState>;
  readonly reusePreviousManifest?: boolean;
}) {
  const { previous, body } = input;
  const event = await createVerifiedContainerAccessEvent({
    body,
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: previous.manifestHash,
    signer: input.signer,
    signerUserId: input.signerUserId,
  });
  const state: ContainerAccessManifestState = {
    ...previous.state,
    epoch: previous.state.epoch + 1,
    previousManifestHash: previous.manifestHash,
    eventHash: event.eventHash,
    ...input.stateOverrides,
  };
  const manifest = input.reusePreviousManifest
    ? previous.manifest
    : await deriveContainerAccessManifest(state);
  const manifestHash = input.reusePreviousManifest
    ? previous.manifestHash
    : await computeAccessManifestHash(manifest);
  const result = await verifyContainerAccessManifest({
    manifest,
    expectedManifestHash: manifestHash,
    event,
    previousManifest: previous,
    previousContainerPath: input.previousContainerPath ?? [previous],
    ...(input.destinationParentContainerPath !== undefined
      ? {
          destinationParentContainerPath: input.destinationParentContainerPath,
        }
      : {}),
    ...(input.principalPolicies !== undefined
      ? { principalPolicies: input.principalPolicies }
      : {}),
    ...(input.authorizationMembership !== undefined
      ? { authorizationMembership: input.authorizationMembership }
      : {}),
  });
  return { event, state, manifest, manifestHash, result };
}
