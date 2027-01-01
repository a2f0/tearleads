import {
  type ContainerUserRecipientKey,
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
  type ContainerCreateArtifacts,
  createContainerArtifacts,
  createContainerKey,
  initialGroupRecipient,
  type WrappedContainerKey,
} from "./containerArtifacts";
import { wrapRootContainerKeyForUser } from "./containerKeyWraps";
import type { RegistrationSigner } from "./signing";
import { toWireRecords } from "./wire";

export interface RootContainerCreateArtifacts extends ContainerCreateArtifacts {
  principalPolicies: PrincipalPolicyRef[];
  request: ContainerMutationRequest;
  userRecipientKeys: ContainerUserRecipientKey[];
}

/** The groups and the user a registration's roots grant, and who signs them. */
export interface RegistrationRootInput extends RegistrationSigner {
  adminGroup?: CreateOrganizationGroupRequest | undefined;
  encapsulationPublicKey: Uint8Array;
  memberGroup?: CreateOrganizationGroupRequest | undefined;
  organizationId: string;
}

export async function createRootContainerArtifacts(
  input: RegistrationRootInput & {
    rootContainerId: string;
    rootMetadataDocumentId: string;
    systemSlot?: ContainerSystemSlot | null | undefined;
    userDeviceStateHash?: string | undefined;
    userKeyEpoch?: number | undefined;
  },
): Promise<RootContainerCreateArtifacts> {
  const key = await createContainerKey(input.rootContainerId);
  const admin = input.adminGroup
    ? await initialGroupRecipient(input.adminGroup)
    : null;
  const member = input.memberGroup
    ? await initialGroupRecipient(input.memberGroup)
    : null;
  const groups = [admin, member].filter((group) => group !== null);
  const userDeviceHead = {
    userId: input.userId,
    userDeviceStateHash: input.userDeviceStateHash ?? "0".repeat(64),
    userKeyEpoch: input.userKeyEpoch ?? 1,
  };
  const body = normalizeContainerAccessEventBody(
    readKeyingCanonicalJson(
      {
        ...key.commitment,
        systemSlot: input.systemSlot ?? null,
        eventType: "container.create",
        parentContainerId: null,
        parentManifestHash: null,
        metadataDocumentId: input.rootMetadataDocumentId,
        directGrants: [
          {
            accessLevel: "admin",
            subjectId: admin?.head.principalId ?? input.userId,
            subjectType: admin?.head.principalType ?? "user",
          },
          ...(member
            ? [
                {
                  accessLevel: "read",
                  subjectId: member.head.principalId,
                  subjectType: member.head.principalType,
                },
              ]
            : []),
        ],
        referencedPrincipalHeads: groups.map(({ head }) => head),
        referencedUserDeviceHeads: admin
          ? []
          : [
              {
                ...userDeviceHead,
                keyFingerprint: await toFingerprint(
                  input.encapsulationPublicKey,
                ),
              },
            ],
      },
      "root container create body",
    ),
  );
  if (body.eventType !== "container.create") {
    throw new Error("Expected normalized container.create body");
  }
  const wrapForAdmin = async (key: WrappedContainerKey) =>
    admin
      ? { ...(await admin.wrap(key)), userRecipientKey: null }
      : wrapRootContainerKeyForUser({
          ...key,
          ...userDeviceHead,
          encapsulationPublicKey: input.encapsulationPublicKey,
        });
  const { artifacts, recipients, request } = await createContainerArtifacts({
    body,
    containerId: input.rootContainerId,
    key,
    label: "root",
    organizationId: input.organizationId,
    parentContainerKeyEpochId: null,
    recipients: async (key) => [
      await wrapForAdmin(key),
      ...(member
        ? [{ ...(await member.wrap(key)), userRecipientKey: null }]
        : []),
    ],
    signer: input,
  });
  const principalPolicies = groups.map(({ policyRef }) => policyRef);
  const userRecipientKeys = recipients.flatMap(({ userRecipientKey }) =>
    userRecipientKey ? [userRecipientKey] : [],
  );

  return {
    ...artifacts,
    principalPolicies,
    request: {
      ...request,
      parentContainerPathRefs: [],
      principalPolicyRefs: principalPolicies,
      userRecipientKeys: toWireRecords(
        userRecipientKeys,
        "root container request user recipient keys",
      ),
    },
    userRecipientKeys,
  };
}
