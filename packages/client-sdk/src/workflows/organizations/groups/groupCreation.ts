import type { EncapsulationKeyPair, SigningKeyPair } from "@tearleads/crypto";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { buildInitialGroupPolicyRequest } from "../../../data/principals/principalPolicyRequest";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import { loadOrganizationExternalAdminPolicy } from "../../principals/externalAdminPolicy";
import type { createGroupMetadataAccess } from "../groupMetadata/groupMetadataAccess";
import {
  cacheGroupPolicy,
  type OrganizationPrincipalPolicyApi,
} from "../groupPolicy/groupPolicyMutationContext";
import type { OrganizationGroupSummary } from "../readModel";
import { commitCreatedGroupToDirectory } from "./organizationGroupDirectory";

export async function createOrganizationGroup(input: {
  readonly metadataAccess: ReturnType<typeof createGroupMetadataAccess>;
  readonly apiClient: OrganizationPrincipalPolicyApi;
  readonly identityTrustDomain: string;
  readonly creatorEncapsulationKeyPair: EncapsulationKeyPair;
  readonly execSql: ExecSql;
  readonly name: string;
  readonly organizationId: string;
  readonly reportSecurityIncident: SecurityIncidentReporter;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<OrganizationGroupSummary> {
  assertProjectionVerificationCurrent(input.stillCurrent);
  await input.apiClient.recoverPendingPrincipalMutation?.(input.organizationId);
  assertProjectionVerificationCurrent(input.stillCurrent);
  const externalAdminPolicy = await loadOrganizationExternalAdminPolicy({
    currentPolicyReader: input.apiClient,
    execSql: input.execSql,
    organizationId: input.organizationId,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    stillCurrent: input.stillCurrent,
  });
  assertProjectionVerificationCurrent(input.stillCurrent);
  if (!externalAdminPolicy) {
    throw new Error("Organization admin authority could not be verified");
  }
  if (!externalAdminPolicy.signerUserIds.includes(input.signerUserId)) {
    throw new Error("Organization admin authority could not be verified");
  }
  const request = await buildInitialGroupPolicyRequest({
    identityTrustDomain: input.identityTrustDomain,
    creatorEncapsulationKeyPair: input.creatorEncapsulationKeyPair,
    externalAuthority: externalAdminPolicy.externalAuthority.currentHead,
    groupId: crypto.randomUUID(),
    includeSignerAsAdmin: false,
    name: input.name,
    metadataKey: await input.metadataAccess.loadEncryptionKey(),
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: input.signingKeyPair,
  });
  const { group, head: expectedHead } = await commitCreatedGroupToDirectory({
    ...input,
    externalAdminPolicy,
    readEncryptedName: input.metadataAccess.readName,
    request,
  });
  assertProjectionVerificationCurrent(input.stillCurrent);
  await cacheGroupPolicy({
    acknowledgedMemberEnvelopes: {
      envelopes: request.initialGroupPolicy.memberEnvelopes,
      epoch: request.initialGroupPolicy.state.keyEpoch,
      principalId: request.groupId,
      principalType: "group",
      stateHash: expectedHead.stateHash,
    },
    apiClient: input.apiClient,
    execSql: input.execSql,
    expectedCurrentHead: expectedHead,
    externalAuthority: externalAdminPolicy.externalAuthority,
    groupId: group.groupId,
    localPolicyCheckpoint: {
      principalId: request.groupId,
      principalType: "group",
      stateHash: expectedHead.stateHash,
      version: expectedHead.version,
    },
    organizationId: input.organizationId,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    stillCurrent: input.stillCurrent,
  });
  assertProjectionVerificationCurrent(input.stillCurrent);
  return { ...group, name: input.name.trim(), nameUnreadable: false };
}
