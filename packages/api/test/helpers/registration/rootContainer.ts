import {
  type AccessEvent,
  type AccessManifest,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  type ContainerKekRecipientTarget,
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
  normalizeContainerAccessEventBody,
  readKeyingCanonicalJson,
  toFingerprint,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type {
  ContainerMutationRequest,
  CreateOrganizationGroupRequest,
  PrincipalPolicyRef,
} from "@tearleads/validators/request";
import {
  wrapRootContainerKeyForManagedPrincipal,
  wrapRootContainerKeyForUser,
} from "./containerKeyWraps";
import {
  principalHeadFromInitialGroupPolicy,
  principalPolicyRefFromInitialGroupPolicy,
} from "./groupPolicyHeads";
import { signRegistrationEvent } from "./signing";
import { toWireRecord, toWireRecords } from "./wire";

export interface RootContainerCreateArtifacts {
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
  principalPolicies: PrincipalPolicyRef[];
  recipientTargets: ContainerKekRecipientTarget[];
  request: ContainerMutationRequest;
  state: ContainerAccessManifestState;
  userRecipientKeys: ContainerUserRecipientKey[];
  wraps: ContainerKeyWrap[];
}

export async function createRootContainerArtifacts(input: {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  systemSlot?: ContainerSystemSlot | null | undefined;
  encapsulationPublicKey: Uint8Array;
  userDeviceStateHash?: string | undefined;
  userKeyEpoch?: number | undefined;
  organizationId: string;
  rootContainerId: string;
  rootMetadataDocumentId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}): Promise<RootContainerCreateArtifacts> {
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId: input.rootContainerId,
    keyEpoch: 1,
    keyMaterial: containerKey,
  });
  const adminPrincipalHead = input.adminGroup
    ? await principalHeadFromInitialGroupPolicy({
        adminGroup: input.adminGroup,
      })
    : null;
  const memberPrincipalHead = input.memberGroup
    ? await principalHeadFromInitialGroupPolicy({
        adminGroup: input.memberGroup,
      })
    : null;
  const principalPolicies = [
    ...(input.adminGroup
      ? [
          await principalPolicyRefFromInitialGroupPolicy({
            adminGroup: input.adminGroup,
          }),
        ]
      : []),
    ...(input.memberGroup
      ? [
          await principalPolicyRefFromInitialGroupPolicy({
            adminGroup: input.memberGroup,
          }),
        ]
      : []),
  ];
  const userDeviceStateHash = input.userDeviceStateHash ?? "0".repeat(64);
  const userKeyEpoch = input.userKeyEpoch ?? 1;
  const directUserDeviceHeads = adminPrincipalHead
    ? []
    : [
        {
          userId: input.userId,
          userDeviceStateHash,
          userKeyEpoch,
          keyFingerprint: await toFingerprint(input.encapsulationPublicKey),
        },
      ];
  const containerKeyPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: input.rootContainerId,
    keyMaterial: containerKey,
  });
  const rawBody: ContainerCreateAccessEventBody = {
    containerKeyPublicKey,
    systemSlot: input.systemSlot ?? null,
    eventType: "container.create",
    parentContainerId: null,
    parentManifestHash: null,
    metadataDocumentId: input.rootMetadataDocumentId,
    containerKeyEpochId,
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: adminPrincipalHead?.principalId ?? input.userId,
        subjectType: adminPrincipalHead?.principalType ?? "user",
      },
      ...(memberPrincipalHead
        ? [
            {
              accessLevel: "read" as const,
              subjectId: memberPrincipalHead.principalId,
              subjectType: "group" as const,
            },
          ]
        : []),
    ],
    referencedPrincipalHeads: [
      ...(adminPrincipalHead ? [adminPrincipalHead] : []),
      ...(memberPrincipalHead ? [memberPrincipalHead] : []),
    ],
    referencedUserDeviceHeads: directUserDeviceHeads,
  };
  const normalizedBody = normalizeContainerAccessEventBody(
    readKeyingCanonicalJson(rawBody, "root container create body"),
  );
  if (normalizedBody.eventType !== "container.create") {
    throw new Error("Expected normalized container.create body");
  }
  const body = normalizedBody;
  const { event, eventHash } = await signRegistrationEvent({
    body,
    eventType: "container.create",
    objectKind: "container",
    objectId: input.rootContainerId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    signerDeviceId: input.signerDeviceId,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signerPrivateKey: input.signingPrivateKey,
    signerUserId: input.userId,
  });
  const state: ContainerAccessManifestState = {
    containerKeyPublicKey,
    systemSlot: body.systemSlot,
    version: 1,
    containerId: input.rootContainerId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    parentContainerId: null,
    parentManifestHash: null,
    metadataDocumentId: input.rootMetadataDocumentId,
    containerKeyEpochId,
    directGrants: body.directGrants,
    referencedPrincipalHeads: body.referencedPrincipalHeads,
    referencedUserDeviceHeads: body.referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const keyEpoch: ContainerKeyEpoch = {
    id: containerKeyEpochId,
    containerId: input.rootContainerId,
    keyEpoch: 1,
    accessManifestHash: manifestHash,
    parentContainerKeyEpochId: null,
    createdByEventHash: eventHash,
    createdByManifestHash: manifestHash,
  };
  const rootRecipient =
    adminPrincipalHead && input.adminGroup
      ? {
          ...(await wrapRootContainerKeyForManagedPrincipal({
            containerKey,
            containerKeyEpochId,
            manifestHash,
            principalEncapsulationPublicKey:
              input.adminGroup.initialGroupPolicy.state.encapsulationPublicKey,
            principalHead: adminPrincipalHead,
          })),
          userRecipientKey: null,
        }
      : await wrapRootContainerKeyForUser({
          containerKey,
          containerKeyEpochId,
          encapsulationPublicKey: input.encapsulationPublicKey,
          manifestHash,
          userDeviceStateHash,
          userKeyEpoch,
          userId: input.userId,
        });
  const memberRecipient =
    memberPrincipalHead && input.memberGroup
      ? await wrapRootContainerKeyForManagedPrincipal({
          containerKey,
          containerKeyEpochId,
          manifestHash,
          principalEncapsulationPublicKey:
            input.memberGroup.initialGroupPolicy.state.encapsulationPublicKey,
          principalHead: memberPrincipalHead,
        })
      : null;
  const recipientTargets = [
    rootRecipient.recipientTarget,
    ...(memberRecipient ? [memberRecipient.recipientTarget] : []),
  ];
  const wraps = [
    rootRecipient.wrap,
    ...(memberRecipient ? [memberRecipient.wrap] : []),
  ];
  const userRecipientKeys = rootRecipient.userRecipientKey
    ? [rootRecipient.userRecipientKey]
    : [];
  const keyTargetHash =
    await computeContainerKekRecipientTargetHash(recipientTargets);
  const keyEpochHash = await computeContainerKeyEpochHash(keyEpoch);

  return {
    body,
    containerKey,
    containerKeyEpochId,
    event,
    eventHash,
    keyEpoch,
    keyEpochHash,
    keyTargetHash,
    manifest,
    manifestHash,
    metadataDocumentId: input.rootMetadataDocumentId,
    principalPolicies,
    recipientTargets,
    request: {
      event: toWireRecord(event, "root container request event"),
      body: toWireRecord(body, "root container request body"),
      expectedManifestHash: manifestHash,
      previousManifestRef: null,
      parentContainerPathRefs: [],
      principalPolicyRefs: principalPolicies,
      keyEpoch: toWireRecord(keyEpoch, "root container request key epoch"),
      predecessorBridge: null,
      keyring: null,
      wraps: toWireRecords(wraps, "root container request wraps"),
      userRecipientKeys: toWireRecords(
        userRecipientKeys,
        "root container request user recipient keys",
      ),
    },
    state,
    userRecipientKeys,
    wraps,
  };
}
