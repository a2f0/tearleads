import type {
  ContainerAccessManifestState,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { ProjectionDependencyUnavailableError } from "../../../src/data/shared/dependencyUnavailable";
import type { ContainerContentsOrganizationHost } from "../../../src/workflows/container-contents";
import { createCurrentGroupMetadataContainerVerifier } from "../../../src/workflows/organizations/groupMetadata/currentGroupMetadataAuthority";
import { withMetadataRootReload } from "../../../src/workflows/organizations/groupMetadata/groupMetadataErrors";
import { createRuntimeGroupMetadataAccess } from "../../../src/workflows/organizations/groupMetadata/groupMetadataRuntime";
import {
  createRuntimeCurrentGroupShare,
  createRuntimeCurrentSharePrincipalPolicy,
} from "../../../src/workflows/organizations/groupShare";
import { beginCommittedReadModel } from "../../../src/workflows/organizations/readModel/committedReadModel";
import type { PrincipalPolicyRuntime } from "../../../src/workflows/principals/principalPolicyService";

const SHARE_READ_MODEL_STAMPS = 1;

async function verifyRuntimeGroupMetadataAuthority(input: {
  readonly runtime: PrincipalPolicyRuntime;
  readonly organizationId: string;
  readonly state: ContainerAccessManifestState;
  readonly organizationReference?: ReferencedPrincipalHead | undefined;
  readonly stillCurrent: () => boolean;
}): Promise<void> {
  const resolveCurrentPolicy =
    input.runtime.principalPolicies.createCurrentPolicyResolver();
  if (!resolveCurrentPolicy)
    throw new ProjectionDependencyUnavailableError(
      "Group metadata requires private paged recovery",
    );
  await createCurrentGroupMetadataContainerVerifier({
    execSql: input.runtime.infra.execSql,
    organizationId: input.organizationId,
    resolveCurrentPolicy,
    stillCurrent: input.stillCurrent,
  })(input.state, input.organizationReference);
}

/** Test-helper host for legacy container-contents workflow tests until retired. */
export const containerContentsOrganizationHost: ContainerContentsOrganizationHost =
  {
    committedReadModel: (scope) => ({
      begin: () =>
        beginCommittedReadModel(
          { ...scope, sessionGeneration: 0 },
          SHARE_READ_MODEL_STAMPS,
        ),
    }),
    createCurrentGroupShare: createRuntimeCurrentGroupShare,
    createCurrentGroupPolicyReader: createRuntimeCurrentSharePrincipalPolicy,
    groupMetadataNameReader: (runtime, organizationId, stillCurrent) =>
      createRuntimeGroupMetadataAccess(runtime, organizationId, stillCurrent)
        .readName,
    verifyGroupMetadataAuthority: verifyRuntimeGroupMetadataAuthority,
    withMetadataRootReload,
  };
