// Registration and additional-organization creation build and persist an
// organization's founding policies, system containers, and profile documents
// through this module.
import {
  type EncapsulationKeyPair,
  type SigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type {
  CreateOrganizationGroupRequest,
  RegistrationRequest,
} from "@tearleads/validators/request";
import { createDocumentSignerDeviceId } from "../../data/documents/documentConstants";
import { buildInitialOrganizationPolicyRequest } from "../../data/principals/organizationPolicyRequest";
import type { UserEncryptionKeyTarget } from "../../data/trustedUserIdentity";
import { resolveDocumentCreateAuthor } from "../documents";
import { groupPolicyMutationHead } from "../organizations/groupPolicy/groupPolicyMutationHead";
import {
  buildInitialGroupPolicyRequest,
  buildInitialMemberGroupPolicyRequest,
} from "../organizations/principalPolicy";
import type { OrganizationProvisioningArtifacts } from "./organizationProvisioningArtifacts";
import {
  buildInitialOrganizationMetadataBootstrap,
  buildInitialRootProvisioning,
  buildInitialRosterProfileBootstrap,
  buildInitialSystemContainerBootstrap,
  type ProvisionedSystemContainerSpec,
} from "./provisioningBootstrapBuilders";
import { createInitialRootMetadataBootstrap } from "./rootMetadataBootstrap";

export type { OrganizationProvisioningArtifacts } from "./organizationProvisioningArtifacts";
export { persistOrganizationProvisioningState } from "./organizationProvisioningPersistence";
export type { ProvisionedSystemContainerSpec } from "./provisioningBootstrapBuilders";

interface OrganizationProvisioningPrincipalPolicies {
  initialAdminGroup: CreateOrganizationGroupRequest;
  initialMemberGroup: CreateOrganizationGroupRequest;
  initialOrganizationPolicy: RegistrationRequest["initialOrganizationPolicy"];
  organizationId: string;
  signingFingerprint: string;
}

/**
 * The freshly built provisioning artifacts, shared by registration and
 * additional-organization creation. `registerIdentity` generates a new
 * `userId`; creating an additional organization reuses the caller's existing
 * one. Registration supplies the personal organization ID planned for the local
 * root. An additional organization receives a fresh ID.
 */
export interface OrganizationProvisioningArtifactsInput {
  organizationId?: string;
  artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  identityTrustDomain: string;
  encapsulationKeyPair: Pick<EncapsulationKeyPair, "publicKey"> &
    Partial<Pick<EncapsulationKeyPair, "secretKey">>;
  organizationProfileName?: string | undefined;
  /**
   * App-owned system containers to provision atomically with the organization
   * (e.g. a trash bin). Omitted/empty leaves the org with only the roster and
   * organization-metadata system containers.
   */
  provisionedSystemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
  rootContainerId: string;
  rosterProfileNickname?: string | undefined;
  signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
  userEncryptionKey: UserEncryptionKeyTarget;
  userEncryptionKeyPair: EncapsulationKeyPair;
  userId: string;
}

async function createOrganizationPrincipalPolicies(input: {
  organizationId?: string;
  artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  identityTrustDomain: string;
  encapsulationKeyPair: Pick<EncapsulationKeyPair, "publicKey"> &
    Partial<Pick<EncapsulationKeyPair, "secretKey">>;
  organizationMetadataContainerId: string;
  rootContainerId: string;
  signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
  userEncryptionKey: UserEncryptionKeyTarget;
  userId: string;
}): Promise<OrganizationProvisioningPrincipalPolicies> {
  const organizationId = input.organizationId ?? crypto.randomUUID();
  const signingFingerprint = await toFingerprint(
    input.signingKeyPair.signingPublicKey,
  );
  const rootSignerDeviceId = createDocumentSignerDeviceId(signingFingerprint);
  const initialAdminGroup = await buildInitialGroupPolicyRequest({
    artifactSigner: input.artifactSigner,
    identityTrustDomain: input.identityTrustDomain,
    creatorEncapsulationKeyPair: input.encapsulationKeyPair,
    creatorUserEncryptionKey: input.userEncryptionKey,
    groupId: crypto.randomUUID(),
    grants: [
      { containerId: input.rootContainerId, accessLevel: "admin" },
      {
        containerId: input.organizationMetadataContainerId,
        accessLevel: "admin",
      },
    ],
    name: "Admins",
    builtinRole: "admins",
    signerDeviceId: rootSignerDeviceId,
    signerUserId: input.userId,
    signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
  const initialMemberGroup = await buildInitialMemberGroupPolicyRequest({
    artifactSigner: input.artifactSigner,
    identityTrustDomain: input.identityTrustDomain,
    creatorEncapsulationKeyPair: input.encapsulationKeyPair,
    creatorUserEncryptionKey: input.userEncryptionKey,
    groupId: crypto.randomUUID(),
    grants: [
      {
        containerId: input.organizationMetadataContainerId,
        accessLevel: "read",
      },
    ],
    signerDeviceId: rootSignerDeviceId,
    signerUserId: input.userId,
    signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
  const initialOrganizationPolicy = await buildInitialOrganizationPolicyRequest(
    {
      artifactSigner: input.artifactSigner,
      identityTrustDomain: input.identityTrustDomain,
      adminGroupId: initialAdminGroup.groupId,
      encapsulationPublicKey: input.encapsulationKeyPair.publicKey,
      groupHeads: await Promise.all([
        groupPolicyMutationHead(initialAdminGroup.initialGroupPolicy),
        groupPolicyMutationHead(initialMemberGroup.initialGroupPolicy),
      ]),
      memberGroupId: initialMemberGroup.groupId,
      organizationId,
      signerDeviceId: rootSignerDeviceId,
      signingKeyPair: input.signingKeyPair,
      userEncryptionKey: input.userEncryptionKey,
      userId: input.userId,
    },
  );

  return {
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy,
    organizationId,
    signingFingerprint,
  };
}

function requireOrganizationProvisioningAuthor(input: {
  readonly artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  readonly organizationId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
  readonly userId: string;
}) {
  const author = resolveDocumentCreateAuthor({
    auth: { organizationId: input.organizationId, userId: input.userId },
    crypto: {
      artifactSigner: input.artifactSigner ?? null,
      signingFingerprint: input.signingFingerprint,
      signingKeyPair: input.signingKeyPair,
    },
  });
  if (!author) {
    throw new Error(
      `Organization provisioning document author context is unavailable for user ${input.userId} in organization ${input.organizationId}.`,
    );
  }
  return author;
}

/** Builds the signed artifacts shared by registration and org creation. */
export async function buildOrganizationProvisioningArtifacts(
  input: OrganizationProvisioningArtifactsInput,
): Promise<OrganizationProvisioningArtifacts> {
  const bootstrap = await createInitialRootMetadataBootstrap(
    input.rootContainerId,
  );
  const organizationMetadataContainerId = crypto.randomUUID();
  const {
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy,
    organizationId,
    signingFingerprint,
  } = await createOrganizationPrincipalPolicies({
    ...input,
    organizationMetadataContainerId,
  });
  const author = requireOrganizationProvisioningAuthor({
    artifactSigner: input.artifactSigner,
    organizationId,
    signingFingerprint,
    signingKeyPair: input.signingKeyPair,
    userId: input.userId,
  });

  const {
    rootContainer,
    rootContainerProjection,
    rootMetadataDocument,
    rootMetadataDocumentRequest,
  } = await buildInitialRootProvisioning({
    adminGroup: initialAdminGroup,
    author,
    bootstrap,
    rootContainerId: input.rootContainerId,
    targetSecretKey: input.userEncryptionKeyPair.secretKey,
  });
  const rosterProfileBootstrap = await buildInitialRosterProfileBootstrap({
    author,
    encapsulationPublicKey: input.encapsulationKeyPair.publicKey,
    initialAdminGroup,
    rosterProfileNickname: input.rosterProfileNickname,
    rootContainer,
    rootContainerProjection,
    targetSecretKey: input.userEncryptionKeyPair.secretKey,
  });
  const organizationMetadataBootstrap =
    await buildInitialOrganizationMetadataBootstrap({
      author,
      containerId: organizationMetadataContainerId,
      initialAdminGroup,
      initialMemberGroup,
      organizationProfileName: input.organizationProfileName,
      rootContainer,
      rootContainerProjection,
      targetSecretKey: input.userEncryptionKeyPair.secretKey,
    });
  const systemContainerBootstraps = await Promise.all(
    (input.provisionedSystemContainers ?? []).map((spec) =>
      buildInitialSystemContainerBootstrap({
        author,
        initialAdminGroup,
        rootContainer,
        rootContainerProjection,
        spec,
        targetSecretKey: input.userEncryptionKeyPair.secretKey,
      }),
    ),
  );

  return {
    replacementAuthorization: null,
    bootstrap,
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy,
    initialRootContainer: rootContainer.plan.request,
    organizationId,
    organizationMetadataBootstrap,
    rootContainer,
    rootMetadataDocument,
    rootMetadataDocumentRequest,
    rosterProfileBootstrap,
    systemContainerBootstraps,
  };
}
