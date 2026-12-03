import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { PrincipalPolicyCurrentEvidence } from "../../data/principalContracts/principalPolicyEvidence";
import type { CurrentPolicyReferenceResolver } from "../../data/principals/currentPolicyReferenceResolver";
import {
  type PreparedPrincipalContainerRematerializationBatch,
  type PrincipalRematerializationPredecessor,
  preparePrincipalContainerRematerializationBatch,
} from "../../workflows/containers/rematerialization";
import { resolveDocumentCreateAuthor } from "../../workflows/documents";
import type { PrincipalPolicyOperation } from "../../workflows/principals/principalPolicyService";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../workflows/shared/runtimeInput";

import type { InternalWorkflowRuntimeInput } from "../runtime/workflowRuntime";

export async function preparePrincipalContainerMutations(input: {
  readonly preceding?: PrincipalRematerializationPredecessor | undefined;
  readonly currentPolicy: Pick<PrincipalPolicyBundleResponse, "currentGrants">;
  readonly groupId: string;
  readonly nextPolicy: PrincipalPolicyCurrentEvidence;
  readonly policyOperation?: PrincipalPolicyOperation | undefined;
  readonly resolveAuthoredPolicyReferences?:
    | CurrentPolicyReferenceResolver
    | undefined;
  readonly organizationId: string;
  readonly revokedContainerId?: string | undefined;
  readonly runtime: InternalWorkflowRuntimeInput;
  readonly stillCurrent: () => boolean;
  readonly recitationStillCurrent?: (() => boolean) | undefined;
}): Promise<PreparedPrincipalContainerRematerializationBatch> {
  const author = resolveDocumentCreateAuthor(input.runtime);
  const targetSecretKey = unwrapSecretKeysFromRuntimeCrypto(
    input.runtime.crypto,
  );
  if (!author || !targetSecretKey) {
    throw new Error(
      "Organization container rematerialization context is unavailable",
    );
  }
  return preparePrincipalContainerRematerializationBatch({
    preceding: input.preceding,
    stillCurrent: input.stillCurrent,
    recitationStillCurrent: input.recitationStillCurrent,
    reportSecurityIncident: input.runtime.util.reportSecurityIncident,
    apiClient: input.runtime.apiClient,
    author,
    execSql: input.runtime.infra.execSql,
    grants: [
      ...new Map(
        [...input.currentPolicy.currentGrants, ...input.nextPolicy.grants].map(
          (grant) => [grant.containerId, grant] as const,
        ),
      ).values(),
    ],
    groupId: input.groupId,
    nextPolicy: input.nextPolicy,
    resolveAuthoredPolicyReferences: input.resolveAuthoredPolicyReferences,
    revokedContainerId: input.revokedContainerId,
    resolveTrustedUserIdentity: input.runtime.resolveTrustedUserIdentity,
    targetSecretKey,
    warmReferencedPrincipalPolicies:
      input.runtime.principalPolicies.createWarmer({
        operation: input.policyOperation,
      }),
  });
}
