import type { ContainerGrantSubjectType } from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import { ContainerMutationService } from "../../workflows/containers";
import { revokeOrganizationContainerGrant } from "../../workflows/organizations";
import { createSelectedCurrentGroupMetadataContainerVerifier } from "../../workflows/organizations/groupMetadata/currentGroupMetadataAuthority";
import { createRuntimeGroupMetadataAccess } from "../../workflows/organizations/groupMetadata/groupMetadataRuntime";
import { createCurrentOrganizationGroup } from "../../workflows/organizations/groups/createCurrentOrganizationGroup";
import { deleteCurrentOrganizationGroup } from "../../workflows/organizations/groups/deleteCurrentOrganizationGroup";
import { createRuntimeCurrentOrganizationMutation } from "../../workflows/organizations/principalMutations/runtimeCurrentOrganizationMutation";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../workflows/shared/runtimeInput";

import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";
import { createCurrentPrincipalMutation } from "./currentPrincipalMutations";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import type { GroupMemberAdmission } from "./recipientAdmission";

export interface OrganizationGrantRef {
  containerId: string;
  subjectId: string;
  subjectType: ContainerGrantSubjectType;
}

export interface OrganizationGroupUserMutationInput {
  groupId: string;
  expectedGroupName: string;
}

export interface AddOrganizationGroupUserInput
  extends OrganizationGroupUserMutationInput {
  targetUserId: string;
}

export interface RemoveOrganizationGroupUserInput
  extends OrganizationGroupUserMutationInput {
  removedUserId: string;
}

interface OrganizationSigningContext {
  artifactSigner: InternalWorkflowRuntimeInput["crypto"]["artifactSigner"];
  identityTrustDomain: string;
  organizationId: string;
  signerDeviceId: string;
  signerUserId: string;
  signingFingerprint: string;
  signingKeyPair: NonNullable<
    InternalWorkflowRuntimeInput["crypto"]["signingKeyPair"]
  >;
}

/** The client's fixed trust domain and the mutation's runtime snapshot. */
interface OrganizationMutationScope {
  readonly identityTrustDomain: string | null;
  readonly runtime: InternalWorkflowRuntimeInput;
}

function requireSigningContext({
  identityTrustDomain,
  runtime,
}: OrganizationMutationScope): OrganizationSigningContext {
  if (
    !identityTrustDomain ||
    !runtime.auth.organizationId ||
    !runtime.auth.userId ||
    !runtime.crypto.signingFingerprint ||
    !runtime.crypto.signingKeyPair
  ) {
    throw new Error("Organization signing context is unavailable");
  }

  const deviceSigner = runtime.crypto.artifactSigner;
  if (deviceSigner?.publicKey) {
    return {
      artifactSigner: deviceSigner,
      identityTrustDomain,
      organizationId: runtime.auth.organizationId,
      signerDeviceId: deviceSigner.deviceName,
      signerUserId: runtime.auth.userId,
      signingFingerprint: deviceSigner.fingerprint,
      signingKeyPair: {
        signingPrivateKey: deviceSigner.privateKey,
        signingPublicKey: deviceSigner.publicKey,
      },
    };
  }

  return {
    artifactSigner: deviceSigner ?? null,
    identityTrustDomain,
    organizationId: runtime.auth.organizationId,
    signerDeviceId: "root",
    signerUserId: runtime.auth.userId,
    signingFingerprint: runtime.crypto.signingFingerprint,
    signingKeyPair: runtime.crypto.signingKeyPair,
  };
}

function requireEncapsulationKeyPair(
  runtime: InternalWorkflowRuntimeInput,
): NonNullable<InternalWorkflowRuntimeInput["crypto"]["encapsulationKeyPair"]> {
  if (!runtime.crypto.encapsulationKeyPair) {
    throw new Error("Organization encryption context is unavailable");
  }

  return runtime.crypto.encapsulationKeyPair;
}

interface PrincipalMutationRuntime extends OrganizationMutationScope {
  readonly stillCurrent: () => boolean;
  readonly readModelCoordinator: OrganizationReadModelCoordinator;
}

export async function addUserToOrganizationGroup(
  input: PrincipalMutationRuntime &
    AddOrganizationGroupUserInput & {
      readonly admission: GroupMemberAdmission;
    },
) {
  const signingContext = requireSigningContext(input);
  return runWithSecurityIncidentReporting(
    input.runtime.util.reportSecurityIncident,
    {
      objectId: input.groupId,
      objectKind: "principal",
      operation: "group.member.add",
      organizationId: signingContext.organizationId,
    },
    async () => {
      const mutateCurrent = createCurrentPrincipalMutation({
        ...signingContext,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      });
      if (!mutateCurrent)
        throw new ProjectionDependencyUnavailableError(
          "Principal history recovery is unavailable",
        );
      // The post-commit read belongs to the session the mutation began in.
      const startedIn = input.readModelCoordinator.sessionGuard(
        signingContext.organizationId,
      );
      const {
        response: { readModel, ...bundle },
      } = await mutateCurrent(input.groupId, {
        kind: "add",
        expectedGroupName: input.expectedGroupName,
        targetUserId: input.targetUserId,
        admission: input.admission,
      });
      // The verified post-commit read is the mutation's own, from the delta
      // its response carried when that applies: callers apply this directory
      // instead of reading the read model a second time.
      const directoryAndGroups =
        await input.readModelCoordinator.reconcileAfterOwnMutation(
          signingContext.organizationId,
          readModel,
          startedIn,
        );
      return { directoryAndGroups, receipt: bundle };
    },
  );
}

export function createGroupForOrganization(
  input: OrganizationMutationScope & {
    readonly name: string;
    readonly readModelCoordinator: OrganizationReadModelCoordinator;
    readonly stillCurrent: () => boolean;
  },
) {
  const signingContext = requireSigningContext(input);
  return runWithSecurityIncidentReporting(
    input.runtime.util.reportSecurityIncident,
    {
      objectId: signingContext.organizationId,
      objectKind: "principal",
      operation: "group.create",
      organizationId: signingContext.organizationId,
    },
    async () => {
      const creatorEncapsulationKeyPair = requireEncapsulationKeyPair(
        input.runtime,
      );
      const mutate = createRuntimeCurrentOrganizationMutation(input.runtime);
      if (!mutate)
        throw new ProjectionDependencyUnavailableError(
          "Principal history recovery is unavailable",
        );
      const { readModel, ...group } = await mutate(
        { ...signingContext, stillCurrent: input.stillCurrent },
        (context) =>
          createCurrentOrganizationGroup({
            ...signingContext,
            context,
            apiClient: input.runtime.apiClient,
            creatorEncapsulationKeyPair,
            currentUserSecretKey: unwrapSecretKeysFromRuntimeCrypto(
              input.runtime.crypto,
            ),
            execSql: input.runtime.infra.execSql,
            name: input.name,
            metadataAccess: createRuntimeGroupMetadataAccess(
              input.runtime,
              signingContext.organizationId,
              context.stillCurrent,
              createSelectedCurrentGroupMetadataContainerVerifier({
                authority: context,
                organizationId: signingContext.organizationId,
                stillCurrent: context.stillCurrent,
              }),
            ),
            reportSecurityIncident: input.runtime.util.reportSecurityIncident,
            resolveTrustedUserIdentity:
              input.runtime.resolveTrustedUserIdentity,
          }),
      );
      // The create's own post-commit read, from the delta its response
      // carried; `undefined` leaves the caller's after-mutation read to it.
      const directoryAndGroups =
        (await input.readModelCoordinator.applyCommittedReadModel(
          signingContext.organizationId,
          readModel,
        )) ?? undefined;
      return { ...group, directoryAndGroups };
    },
  );
}

export function deleteGroupForOrganization(
  input: OrganizationMutationScope & {
    readonly groupId: string;
    readonly stillCurrent: () => boolean;
  },
) {
  const signingContext = requireSigningContext(input);
  return runWithSecurityIncidentReporting(
    input.runtime.util.reportSecurityIncident,
    {
      objectId: input.groupId,
      objectKind: "principal",
      operation: "group.delete",
      organizationId: signingContext.organizationId,
    },
    () => {
      const mutate = createRuntimeCurrentOrganizationMutation(input.runtime);
      if (!mutate)
        throw new ProjectionDependencyUnavailableError(
          "Principal history recovery is unavailable",
        );
      return mutate(
        { ...signingContext, stillCurrent: input.stillCurrent },
        (context) =>
          deleteCurrentOrganizationGroup({
            ...signingContext,
            context,
            currentUserSecretKey: unwrapSecretKeysFromRuntimeCrypto(
              input.runtime.crypto,
            ),
            groupId: input.groupId,
            apiClient: input.runtime.apiClient,
            resolveTrustedUserIdentity:
              input.runtime.resolveTrustedUserIdentity,
          }),
      );
    },
  );
}

export async function removeUserFromOrganizationGroup(
  input: PrincipalMutationRuntime & RemoveOrganizationGroupUserInput,
) {
  const signingContext = requireSigningContext(input);
  return runWithSecurityIncidentReporting(
    input.runtime.util.reportSecurityIncident,
    {
      objectId: input.groupId,
      objectKind: "principal",
      operation: "group.member.remove",
      organizationId: signingContext.organizationId,
    },
    async () => {
      const mutateCurrent = createCurrentPrincipalMutation({
        ...signingContext,
        runtime: input.runtime,
        stillCurrent: input.stillCurrent,
      });
      if (!mutateCurrent)
        throw new ProjectionDependencyUnavailableError(
          "Principal history recovery is unavailable",
        );
      // The post-commit read belongs to the session the mutation began in.
      const startedIn = input.readModelCoordinator.sessionGuard(
        signingContext.organizationId,
      );
      const {
        response: { readModel, ...bundle },
      } = await mutateCurrent(input.groupId, {
        kind: "remove",
        expectedGroupName: input.expectedGroupName,
        removedUserId: input.removedUserId,
      });
      // The verified post-commit read is the mutation's own, from the delta
      // its response carried when that applies: callers apply this directory
      // instead of reading the read model a second time.
      const directoryAndGroups =
        await input.readModelCoordinator.reconcileAfterOwnMutation(
          signingContext.organizationId,
          readModel,
          startedIn,
        );
      return { directoryAndGroups, receipt: bundle };
    },
  );
}

export async function revokeOrganizationGrant(
  input: PrincipalMutationRuntime & OrganizationGrantRef,
) {
  const signingContext = requireSigningContext(input);
  requireEncapsulationKeyPair(input.runtime);
  if (input.runtime.infra.dbStatus !== "ready") {
    throw new Error("Organization local database is unavailable");
  }

  return runWithSecurityIncidentReporting(
    input.runtime.util.reportSecurityIncident,
    {
      objectId: input.subjectId,
      objectKind: "principal",
      operation: "principal.grant.revoke",
      organizationId: signingContext.organizationId,
    },
    async () => {
      const revoke = async () => {
        if (input.subjectType === "group") {
          const mutateCurrent = createCurrentPrincipalMutation({
            ...signingContext,
            runtime: input.runtime,
            stillCurrent: input.stillCurrent,
          });
          if (!mutateCurrent)
            throw new ProjectionDependencyUnavailableError(
              "Principal history recovery is unavailable",
            );
          // The post-commit read belongs to the session the revoke began in.
          const startedIn = input.readModelCoordinator.sessionGuard(
            signingContext.organizationId,
          );
          const { readModel, ...receipt } = (
            await mutateCurrent(input.subjectId, {
              kind: "revoke",
              revokedContainerId: input.containerId,
            })
          ).response;
          return { readModel, receipt, startedIn };
        }
        const encapsulationSecretKey = unwrapSecretKeysFromRuntimeCrypto(
          input.runtime.crypto,
        );
        if (!encapsulationSecretKey) {
          throw new ProjectionDependencyUnavailableError(
            "User encryption keys are unavailable",
          );
        }
        const receipt = await revokeOrganizationContainerGrant({
          stillCurrent: input.stillCurrent,
          containerId: input.containerId,
          containers: new ContainerMutationService({
            api: input.runtime.apiClient,
            encapsulationSecretKey,
            execSql: input.runtime.infra.execSql,
            reportSecurityIncident: input.runtime.util.reportSecurityIncident,
            resolveTrustedUserIdentity:
              input.runtime.resolveTrustedUserIdentity,
          }),
          revokedSubject: {
            subjectId: input.subjectId,
            subjectType: input.subjectType,
          },
          resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
          warmReferencedPrincipalPolicies:
            input.runtime.principalPolicies.createWarmer(),
          ...signingContext,
        });
        return { readModel: undefined, receipt, startedIn: undefined };
      };
      const { readModel, receipt, startedIn } = await revoke();
      await input.readModelCoordinator.reconcileAfterOwnMutation(
        signingContext.organizationId,
        readModel,
        startedIn,
      );
      return receipt;
    },
  );
}
