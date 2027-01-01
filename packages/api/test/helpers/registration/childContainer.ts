import {
  type ContainerKekRecipientTarget,
  deriveContainerKekWrappingPublicKey,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type {
  ContainerMutationRequest,
  CreateOrganizationGroupRequest,
} from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { parentKekRef } from "../containers/containerKeying";
import { containerManifestRefs } from "../containers/containerManifestRefs";
import {
  type ContainerCreateArtifacts,
  createContainerArtifacts,
  createContainerKey,
  initialGroupRecipient,
  type WrappedContainerKey,
} from "./containerArtifacts";
import type { RootContainerCreateArtifacts } from "./rootContainer";
import type { RegistrationSigner } from "./signing";
import { toWireRecord, toWireRecords } from "./wire";

interface ChildContainerCreateArtifacts extends ContainerCreateArtifacts {
  request: ContainerMutationRequest;
}

type ServedContainerKek =
  ContainerWriterProjectionResponse["containerKeks"][number];

/** Wraps a child's key for its parent, whose key is `parentKey`. */
async function wrapForParent(
  parentKek: ServedContainerKek,
  parentKey: Uint8Array,
  key: WrappedContainerKey,
) {
  const parentPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: parentKek.containerId,
    keyMaterial: parentKey,
  });
  const [wrapped] = await wrapDekForRecipients(key.containerKey, [
    base64ToBytes(parentPublicKey),
  ]);
  if (!wrapped) throw new Error("Missing parent wrapping fixture");
  const recipientTarget: ContainerKekRecipientTarget = {
    recipientKind: "container",
    recipientId: parentKek.containerId,
    recipientKeyEpochId: parentKek.containerKeyEpochId,
    recipientKeyFingerprint: parentKek.keyEpochHash,
  };
  return {
    recipientTarget,
    wrap: {
      ...recipientTarget,
      containerKeyEpochId: key.containerKeyEpochId,
      kemCipherText: bytesToBase64(wrapped.kemCipherText),
      wrappedKey: bytesToBase64(wrapped.wrappedKey),
      wrapManifestHash: key.manifestHash,
    },
  };
}

export async function createChildContainerArtifacts(
  input: RegistrationSigner & {
    metadataDocumentId: string;
    systemSlot: string;
    managedGrant?:
      | { accessLevel: "read"; group: CreateOrganizationGroupRequest }
      | undefined;
    parent: RootContainerCreateArtifacts;
    parentProjection: ContainerWriterProjectionResponse;
  },
): Promise<ChildContainerCreateArtifacts> {
  const { managedGrant, parent, parentProjection } = input;
  const parentKek = parentProjection.containerKeks.at(-1);
  if (!parentKek) {
    throw new Error("Missing parent container KEK for child fixture");
  }

  const containerId = input.metadataDocumentId;
  const key = await createContainerKey(containerId);
  const managed = managedGrant && {
    accessLevel: managedGrant.accessLevel,
    ...(await initialGroupRecipient(managedGrant.group)),
  };
  const { artifacts, request } = await createContainerArtifacts({
    body: {
      ...key.commitment,
      systemSlot: input.systemSlot,
      eventType: "container.create",
      parentContainerId: parent.state.containerId,
      parentManifestHash: parent.manifestHash,
      metadataDocumentId: input.metadataDocumentId,
      directGrants: managed
        ? [
            {
              accessLevel: managed.accessLevel,
              subjectId: managed.head.principalId,
              subjectType: managed.head.principalType,
            },
          ]
        : [],
      referencedPrincipalHeads: managed ? [managed.head] : [],
      referencedUserDeviceHeads: [],
    },
    containerId,
    key,
    dependencyManifestHashes: parentProjection.path.map(
      (bundle) => bundle.manifestHash,
    ),
    label: "child",
    organizationId: parent.state.organizationId,
    parentContainerKeyEpochId: parentKek.containerKeyEpochId,
    recipients: async (key) => [
      await wrapForParent(parentKek, parent.containerKey, key),
      ...(managed ? [await managed.wrap(key)] : []),
    ],
    signer: input,
  });

  return {
    ...artifacts,
    request: {
      ...request,
      parentContainerPathRefs: containerManifestRefs(parentProjection.path),
      // The Members group policy justifies the group KEK recipient target; the
      // parent's Admins policy justifies writing under the root parent.
      principalPolicyRefs: [
        ...parent.principalPolicies,
        ...(managed ? [managed.policyRef] : []),
      ],
      parentKekRef: parentKekRef(parentKek),
      userRecipientKeys: [],
    },
  };
}

export function childContainerProjectionFromArtifacts(input: {
  child: ChildContainerCreateArtifacts;
  parentProjection: ContainerWriterProjectionResponse;
}): ContainerWriterProjectionResponse {
  const parentKek = input.parentProjection.containerKeks.at(-1);
  if (!parentKek) {
    throw new Error(
      "Missing parent container KEK for child projection fixture",
    );
  }

  return {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    containerId: input.child.state.containerId,
    organizationId: input.child.state.organizationId,
    path: [
      ...input.parentProjection.path,
      {
        event: {
          event: toWireRecord(input.child.event, "child container event"),
          body: toWireRecord(input.child.body, "child container event body"),
          eventHash: input.child.eventHash,
        },
        manifest: toWireRecord(
          input.child.manifest,
          "child container manifest",
        ),
        manifestHash: input.child.manifestHash,
        state: toWireRecord(input.child.state, "child container state"),
      },
    ],
    containerKeks: [
      ...input.parentProjection.containerKeks,
      {
        containerId: input.child.state.containerId,
        accessManifestHash: input.child.manifestHash,
        containerKeyEpochId: input.child.containerKeyEpochId,
        containerKeyEpoch: input.child.keyEpoch.keyEpoch,
        keyEpoch: toWireRecord(
          input.child.keyEpoch,
          "child container key epoch",
        ),
        keyEpochHash: input.child.keyEpochHash,
        keyTargetHash: input.child.keyTargetHash,
        containerManifestHistory: [],
        keyring: null,
        parentContainerKeyEpochId: parentKek.containerKeyEpochId,
        recipientTargets: toWireRecords(
          input.child.recipientTargets,
          "child container recipient targets",
        ),
        wraps: toWireRecords(input.child.wraps, "child container wraps"),
      },
    ],
  };
}
