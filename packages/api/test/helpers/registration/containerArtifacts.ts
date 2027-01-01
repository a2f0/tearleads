import {
  type AccessEvent,
  type AccessManifest,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  type ContainerKekRecipientTarget,
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
} from "@tearleads/crypto";
import type { CreateOrganizationGroupRequest } from "@tearleads/validators/request";
import { createdContainerState } from "../containers/containerEventWire";
import { principalPolicyRef } from "../principals/principalPolicyRefs";
import { wrapRootContainerKeyForManagedPrincipal } from "./containerKeyWraps";
import { principalHeadFromInitialGroupPolicy } from "./groupPolicyHeads";
import { type RegistrationSigner, signRegistrationEvent } from "./signing";
import { toWireRecord, toWireRecords } from "./wire";

export interface ContainerCreateArtifacts {
  body: ContainerCreateAccessEventBody;
  containerKey: Uint8Array;
  containerKeyEpochId: string;
  event: AccessEvent;
  eventHash: string;
  keyEpoch: ContainerKeyEpoch;
  keyEpochHash: string;
  keyTargetHash: string;
  manifest: AccessManifest;
  manifestHash: string;
  metadataDocumentId: string;
  recipientTargets: ContainerKekRecipientTarget[];
  state: ContainerAccessManifestState;
  wraps: ContainerKeyWrap[];
}

/** A container's first key, and the event fields that commit to it. */
export async function createContainerKey(containerId: string) {
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  return {
    commitment: {
      containerKeyEpochId: await computeContainerKekMaterialId({
        containerId,
        keyEpoch: 1,
        keyMaterial: containerKey,
      }),
      containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
        containerId,
        keyMaterial: containerKey,
      }),
    },
    containerKey,
  };
}

/** The key a wrap carries, and the manifest it is made under. */
export interface WrappedContainerKey {
  containerKey: Uint8Array;
  containerKeyEpochId: string;
  manifestHash: string;
}

/** What a container cites of a group it grants, and the group's key wrap. */
export async function initialGroupRecipient(
  group: CreateOrganizationGroupRequest,
) {
  const head = await principalHeadFromInitialGroupPolicy({ group });
  return {
    head,
    policyRef: principalPolicyRef(head),
    wrap: (key: WrappedContainerKey) =>
      wrapRootContainerKeyForManagedPrincipal({
        ...key,
        principalEncapsulationPublicKey:
          group.initialGroupPolicy.state.encapsulationPublicKey,
        principalHead: head,
      }),
  };
}

/** Signs the creation of a container and wraps its key for `recipients`. */
export async function createContainerArtifacts<
  Recipient extends {
    recipientTarget: ContainerKekRecipientTarget;
    wrap: ContainerKeyWrap;
  },
>(input: {
  body: ContainerCreateAccessEventBody;
  containerId: string;
  dependencyManifestHashes?: readonly string[];
  key: Awaited<ReturnType<typeof createContainerKey>>;
  label: "child" | "root";
  organizationId: string;
  parentContainerKeyEpochId: string | null;
  recipients: (key: WrappedContainerKey) => Promise<readonly Recipient[]>;
  signer: RegistrationSigner;
}) {
  const { body, containerId, organizationId } = input;
  const { commitment, containerKey } = input.key;
  const { containerKeyEpochId } = commitment;
  const { event, eventHash } = await signRegistrationEvent({
    body,
    dependencyManifestHashes: input.dependencyManifestHashes ?? [],
    objectKind: "container",
    objectId: containerId,
    organizationId,
    signer: input.signer,
  });
  const state = createdContainerState(body, {
    containerId,
    eventHash,
    organizationId,
  });
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const keyEpoch: ContainerKeyEpoch = {
    id: containerKeyEpochId,
    containerId,
    keyEpoch: 1,
    accessManifestHash: manifestHash,
    parentContainerKeyEpochId: input.parentContainerKeyEpochId,
    createdByEventHash: eventHash,
    createdByManifestHash: manifestHash,
  };
  const recipients = await input.recipients({
    containerKey,
    containerKeyEpochId,
    manifestHash,
  });
  const recipientTargets = recipients.map(
    ({ recipientTarget }) => recipientTarget,
  );
  const wraps = recipients.map(({ wrap }) => wrap);
  const artifacts: ContainerCreateArtifacts = {
    body,
    containerKey,
    containerKeyEpochId,
    event,
    eventHash,
    keyEpoch,
    keyEpochHash: await computeContainerKeyEpochHash(keyEpoch),
    keyTargetHash:
      await computeContainerKekRecipientTargetHash(recipientTargets),
    manifest,
    manifestHash,
    metadataDocumentId: body.metadataDocumentId,
    recipientTargets,
    state,
    wraps,
  };
  const label = `${input.label} container request`;
  return {
    artifacts,
    recipients,
    request: {
      event: toWireRecord(event, `${label} event`),
      body: toWireRecord(body, `${label} body`),
      expectedManifestHash: manifestHash,
      previousManifestRef: null,
      keyEpoch: toWireRecord(keyEpoch, `${label} key epoch`),
      predecessorBridge: null,
      keyring: null,
      wraps: toWireRecords(wraps, `${label} wraps`),
    },
  };
}
