import type {
  ContainerAccessEventBody,
  ContainerAccessManifestState,
  ContainerGrantPrincipalHead,
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedAccessEvent,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  type ContainerEventSigner,
  createManifestBundle,
  loadPrincipalPoliciesForContainerPaths,
  uniqueManifestHashes,
  type WireRecord,
} from "./containerEventWire";
import { createContainerKeyEpoch, parentKekRef } from "./containerKeying";
import {
  containerManifestRef,
  containerManifestRefs,
} from "./containerManifestRefs";
import { principalPolicyRefs } from "./principalPolicyRefs";

export async function assembleContainerCreateRequest(input: {
  readonly buildWraps: (manifestHash: string) => readonly ContainerKeyWrap[];
  readonly containerId: string;
  readonly containerKeyEpochId: string;
  readonly dependencyManifestHashes: readonly string[];
  readonly directGrants?: ContainerAccessManifestState["directGrants"];
  readonly metadataDocumentId: string;
  readonly parent: AccessManifestBundleWire;
  readonly parentContainerPath: readonly AccessManifestBundleWire[];
  readonly parentKekState: VerifiedContainerKekState;
  readonly parentManifestHash?: string;
  readonly referencedUserDeviceHeads?: ContainerAccessManifestState["referencedUserDeviceHeads"];
  readonly signEvent: ContainerEventSigner;
  readonly signer: TestUser;
  readonly systemSlot?: string | null;
  readonly userRecipientKeys?: readonly ContainerUserRecipientKey[];
}): Promise<ContainerMutationRequest> {
  const parent = asVerifiedContainerManifest(input.parent);
  const parentManifestHash =
    input.parentManifestHash ?? input.parent.manifestHash;
  const directGrants = input.directGrants ?? [];
  const referencedUserDeviceHeads = input.referencedUserDeviceHeads ?? [];
  const containerKeyPublicKey = containerWrappingPublicKeyForTest(
    input.containerKeyEpochId,
  );
  const systemSlot = input.systemSlot ?? null;
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey,
    systemSlot,
    eventType: "container.create",
    parentContainerId: parent.state.containerId,
    parentManifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads,
  };
  const event = await input.signEvent({
    body,
    dependencyManifestHashes: input.dependencyManifestHashes,
    objectId: input.containerId,
    organizationId: parent.state.organizationId,
    previousManifestHash: null,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      containerKeyPublicKey,
      systemSlot,
      version: 1,
      containerId: input.containerId,
      organizationId: parent.state.organizationId,
      epoch: 1,
      previousManifestHash: null,
      eventHash: event.eventHash,
      parentContainerId: parent.state.containerId,
      parentManifestHash,
      metadataDocumentId: input.metadataDocumentId,
      containerKeyEpochId: input.containerKeyEpochId,
      directGrants,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads,
    },
    event,
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId: input.containerKeyEpochId,
    keyEpoch: 1,
    manifest: bundle,
    parentKekState: input.parentKekState,
  });
  const wraps = input.buildWraps(bundle.manifestHash);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.parentContainerPath,
  ]);

  return {
    event: event.event as unknown as WireRecord,
    body: body as unknown,
    expectedManifestHash: bundle.manifestHash,
    parentContainerPathRefs: containerManifestRefs(input.parentContainerPath),
    principalPolicyRefs: principalPolicyRefs(principalPolicies),
    keyEpoch: keyEpoch as unknown as WireRecord,
    keyring: null,
    predecessorBridge: null,
    wraps: wraps as unknown as WireRecord[],
    parentKekRef: parentKekRef(input.parentKekState),
    userRecipientKeys: (input.userRecipientKeys ??
      []) as unknown as WireRecord[],
  };
}

export async function assembleContainerGrantRequest(input: {
  readonly buildWraps: (
    manifestHash: string,
  ) => readonly ContainerKeyWrap[] | Promise<readonly ContainerKeyWrap[]>;
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly dependencyManifestHashes?: readonly string[];
  readonly directGrants?: ContainerAccessManifestState["directGrants"];
  readonly grant: Extract<
    ContainerAccessEventBody,
    { eventType: "container.grant" }
  >["grant"];
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
  readonly referencedPrincipalHead: ContainerGrantPrincipalHead | null;
  readonly referencedPrincipalHeads?: ContainerAccessManifestState["referencedPrincipalHeads"];
  readonly referencedUserDeviceHead:
    | ContainerAccessManifestState["referencedUserDeviceHeads"][number]
    | null;
  readonly referencedUserDeviceHeads?: ContainerAccessManifestState["referencedUserDeviceHeads"];
  readonly signEvent: ContainerEventSigner;
  readonly signer: TestUser;
  readonly userRecipientKeys: readonly ContainerUserRecipientKey[];
}): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly request: ContainerMutationRequest;
}> {
  const previous = asVerifiedContainerManifest(input.previous);
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey: previous.state.containerKeyPublicKey,
    eventType: "container.grant",
    containerKeyEpochId: previous.state.containerKeyEpochId,
    grant: input.grant,
    referencedPrincipalHead: input.referencedPrincipalHead,
    referencedUserDeviceHead: input.referencedUserDeviceHead,
  };
  const event = await input.signEvent({
    body,
    dependencyManifestHashes:
      input.dependencyManifestHashes ??
      uniqueManifestHashes(input.previousContainerPath),
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...previous.state,
      epoch: previous.state.epoch + 1,
      previousManifestHash: input.previous.manifestHash,
      eventHash: event.eventHash,
      ...(input.directGrants ? { directGrants: input.directGrants } : {}),
      ...(input.referencedPrincipalHeads
        ? { referencedPrincipalHeads: input.referencedPrincipalHeads }
        : {}),
      ...(input.referencedUserDeviceHeads
        ? { referencedUserDeviceHeads: input.referencedUserDeviceHeads }
        : {}),
    },
    event,
  );
  const wraps = await input.buildWraps(bundle.manifestHash);

  return {
    bundle,
    request: {
      event: event.event as unknown as WireRecord,
      body: body as unknown,
      expectedManifestHash: bundle.manifestHash,
      previousManifestRef: containerManifestRef(input.previous),
      previousContainerPathRefs: containerManifestRefs(
        input.previousContainerPath,
      ),
      containerManifestHistoryRefs: containerManifestRefs(
        input.containerManifestHistory ?? [input.previous],
      ),
      principalPolicyRefs: principalPolicyRefs(input.principalPolicies),
      keyEpoch: input.previousKekState.keyEpoch as unknown as WireRecord,
      keyring: null,
      predecessorBridge: null,
      wraps: wraps as unknown as WireRecord[],
      parentKekRef: parentKekRef(input.parentKekState),
      userRecipientKeys: input.userRecipientKeys as unknown as WireRecord[],
    },
  };
}

export async function assembleContainerRotationRequest(input: {
  readonly body: Extract<
    ContainerAccessEventBody,
    { eventType: "container.move" | "container.rekey" | "container.revoke" }
  > & {
    readonly containerKeyEpochId: string;
    readonly containerKeyPublicKey: string;
  };
  readonly buildWraps: (
    bundle: AccessManifestBundleWire,
    keyEpoch: ContainerKeyEpoch,
  ) => readonly ContainerKeyWrap[] | Promise<readonly ContainerKeyWrap[]>;
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly dependencyManifestHashes?: readonly string[];
  readonly destinationParentPath?: readonly AccessManifestBundleWire[];
  readonly keyring: ContainerKekKeyring;
  readonly nextStatePatch?: Partial<ContainerAccessManifestState>;
  readonly parentKekState?: VerifiedContainerKekState | null | undefined;
  readonly predecessorBridge: ContainerKekPredecessorBridge;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
  readonly signEvent: ContainerEventSigner;
  readonly signer: TestUser;
  readonly userRecipientKeys: readonly ContainerUserRecipientKey[];
}): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly event: VerifiedAccessEvent;
  readonly keyEpoch: ContainerKeyEpoch;
  readonly request: ContainerMutationRequest;
  readonly wraps: readonly ContainerKeyWrap[];
}> {
  const previous = asVerifiedContainerManifest(input.previous);
  const dependencyPaths = input.destinationParentPath
    ? [...input.previousContainerPath, ...input.destinationParentPath]
    : input.previousContainerPath;
  const event = await input.signEvent({
    body: input.body,
    dependencyManifestHashes:
      input.dependencyManifestHashes ?? uniqueManifestHashes(dependencyPaths),
    objectId: previous.state.containerId,
    organizationId: previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...previous.state,
      ...input.nextStatePatch,
      containerKeyPublicKey: input.body.containerKeyPublicKey,
      epoch: previous.state.epoch + 1,
      previousManifestHash: input.previous.manifestHash,
      eventHash: event.eventHash,
      containerKeyEpochId: input.body.containerKeyEpochId,
    },
    event,
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId: input.body.containerKeyEpochId,
    keyEpoch: input.previousKekState.containerKeyEpoch + 1,
    manifest: bundle,
    parentKekState: input.parentKekState ?? null,
  });
  const wraps = await input.buildWraps(bundle, keyEpoch);

  return {
    bundle,
    event,
    keyEpoch,
    wraps,
    request: {
      event: event.event as unknown as WireRecord,
      body: input.body as unknown,
      expectedManifestHash: bundle.manifestHash,
      previousManifestRef: containerManifestRef(input.previous),
      previousContainerPathRefs: containerManifestRefs(
        input.previousContainerPath,
      ),
      ...(input.destinationParentPath
        ? {
            destinationParentContainerPathRefs: containerManifestRefs(
              input.destinationParentPath,
            ),
          }
        : {}),
      ...(input.containerManifestHistory
        ? {
            containerManifestHistoryRefs: containerManifestRefs(
              input.containerManifestHistory,
            ),
          }
        : {}),
      principalPolicyRefs: principalPolicyRefs(input.principalPolicies),
      keyEpoch: keyEpoch as unknown as WireRecord,
      keyring: input.keyring as unknown as WireRecord,
      predecessorBridge: input.predecessorBridge as unknown as WireRecord,
      wraps: wraps as unknown as WireRecord[],
      ...(input.parentKekState !== undefined
        ? { parentKekRef: parentKekRef(input.parentKekState) }
        : {}),
      userRecipientKeys: input.userRecipientKeys as unknown as WireRecord[],
    },
  };
}
