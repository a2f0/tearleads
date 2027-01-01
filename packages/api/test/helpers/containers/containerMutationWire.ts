import type {
  ContainerAccessEventBody,
  ContainerAccessManifestState,
  ContainerCreateAccessEventBody,
  ContainerGrantPrincipalHead,
  ContainerKekKeyring,
  ContainerKekPredecessorBridge,
  ContainerKeyEpoch,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { principalPolicyRefs } from "../principals/principalPolicyRefs";
import {
  asVerifiedContainerManifest,
  type ContainerEventSigner,
  createdContainerState,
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
  const body: ContainerCreateAccessEventBody = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      input.containerKeyEpochId,
    ),
    systemSlot: input.systemSlot ?? null,
    eventType: "container.create",
    parentContainerId: parent.state.containerId,
    parentManifestHash: input.parentManifestHash ?? input.parent.manifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants: input.directGrants ?? [],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: input.referencedUserDeviceHeads ?? [],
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
    createdContainerState(body, {
      containerId: input.containerId,
      eventHash: event.eventHash,
      organizationId: parent.state.organizationId,
    }),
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

/** The committed head a mutation signs over, and who signs it. */
interface SignedHead {
  readonly dependencyManifestHashes?: readonly string[];
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
  readonly signEvent: ContainerEventSigner;
  readonly signer: TestUser;
  readonly userRecipientKeys: readonly ContainerUserRecipientKey[];
}

/** Signs `body` over the head, which leaves its state with `changes`. */
async function signNextHead(
  input: SignedHead,
  body: ContainerAccessEventBody,
  dependencyPath: readonly AccessManifestBundleWire[],
  changes: Partial<ContainerAccessManifestState>,
) {
  const { state } = asVerifiedContainerManifest(input.previous);
  const previousManifestHash = input.previous.manifestHash;
  const event = await input.signEvent({
    body,
    dependencyManifestHashes:
      input.dependencyManifestHashes ?? uniqueManifestHashes(dependencyPath),
    objectId: state.containerId,
    organizationId: state.organizationId,
    previousManifestHash,
    signer: input.signer,
  });
  const bundle = await createManifestBundle(
    {
      ...state,
      ...changes,
      epoch: state.epoch + 1,
      previousManifestHash,
      eventHash: event.eventHash,
    },
    event,
  );
  return {
    bundle,
    signedRequest: {
      event: event.event as unknown as WireRecord,
      body: body as unknown,
      expectedManifestHash: bundle.manifestHash,
      previousManifestRef: containerManifestRef(input.previous),
      previousContainerPathRefs: containerManifestRefs(
        input.previousContainerPath,
      ),
      principalPolicyRefs: principalPolicyRefs(input.principalPolicies),
      userRecipientKeys: input.userRecipientKeys as unknown as WireRecord[],
    },
  };
}

interface ContainerGrantRequestInput extends SignedHead {
  readonly buildWraps: (
    manifestHash: string,
  ) => readonly ContainerKeyWrap[] | Promise<readonly ContainerKeyWrap[]>;
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly directGrants?: ContainerAccessManifestState["directGrants"];
  readonly grant: Extract<
    ContainerAccessEventBody,
    { eventType: "container.grant" }
  >["grant"];
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly referencedPrincipalHead: ContainerGrantPrincipalHead | null;
  readonly referencedPrincipalHeads?: ContainerAccessManifestState["referencedPrincipalHeads"];
  readonly referencedUserDeviceHead:
    | ContainerAccessManifestState["referencedUserDeviceHeads"][number]
    | null;
  readonly referencedUserDeviceHeads?: ContainerAccessManifestState["referencedUserDeviceHeads"];
}

export async function assembleContainerGrantRequest(
  input: ContainerGrantRequestInput,
): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly request: ContainerMutationRequest;
}> {
  const { state } = asVerifiedContainerManifest(input.previous);
  const { bundle, signedRequest } = await signNextHead(
    input,
    {
      containerKeyPublicKey: state.containerKeyPublicKey,
      eventType: "container.grant",
      containerKeyEpochId: state.containerKeyEpochId,
      grant: input.grant,
      referencedPrincipalHead: input.referencedPrincipalHead,
      referencedUserDeviceHead: input.referencedUserDeviceHead,
    },
    input.previousContainerPath,
    {
      ...(input.directGrants ? { directGrants: input.directGrants } : {}),
      ...(input.referencedPrincipalHeads
        ? { referencedPrincipalHeads: input.referencedPrincipalHeads }
        : {}),
      ...(input.referencedUserDeviceHeads
        ? { referencedUserDeviceHeads: input.referencedUserDeviceHeads }
        : {}),
    },
  );
  const wraps = await input.buildWraps(bundle.manifestHash);

  return {
    bundle,
    request: {
      ...signedRequest,
      containerManifestHistoryRefs: containerManifestRefs(
        input.containerManifestHistory ?? [input.previous],
      ),
      keyEpoch: input.previousKekState.keyEpoch as unknown as WireRecord,
      keyring: null,
      predecessorBridge: null,
      wraps: wraps as unknown as WireRecord[],
      parentKekRef: parentKekRef(input.parentKekState),
    },
  };
}

interface ContainerRotationRequestInput extends SignedHead {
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
  readonly destinationParentPath?: readonly AccessManifestBundleWire[];
  readonly keyring: ContainerKekKeyring;
  readonly nextStatePatch?: Partial<ContainerAccessManifestState>;
  readonly parentKekState?: VerifiedContainerKekState | null | undefined;
  readonly predecessorBridge: ContainerKekPredecessorBridge;
}

export async function assembleContainerRotationRequest(
  input: ContainerRotationRequestInput,
): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly keyEpoch: ContainerKeyEpoch;
  readonly request: ContainerMutationRequest;
  readonly wraps: readonly ContainerKeyWrap[];
}> {
  const { containerKeyEpochId, containerKeyPublicKey } = input.body;
  const { bundle, signedRequest } = await signNextHead(
    input,
    input.body,
    [...input.previousContainerPath, ...(input.destinationParentPath ?? [])],
    { ...input.nextStatePatch, containerKeyEpochId, containerKeyPublicKey },
  );
  const keyEpoch = createContainerKeyEpoch({
    containerKeyEpochId,
    keyEpoch: input.previousKekState.containerKeyEpoch + 1,
    manifest: bundle,
    parentKekState: input.parentKekState ?? null,
  });
  const wraps = await input.buildWraps(bundle, keyEpoch);

  return {
    bundle,
    keyEpoch,
    wraps,
    request: {
      ...signedRequest,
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
      keyEpoch: keyEpoch as unknown as WireRecord,
      keyring: input.keyring as unknown as WireRecord,
      predecessorBridge: input.predecessorBridge as unknown as WireRecord,
      wraps: wraps as unknown as WireRecord[],
      ...(input.parentKekState !== undefined
        ? { parentKekRef: parentKekRef(input.parentKekState) }
        : {}),
    },
  };
}
