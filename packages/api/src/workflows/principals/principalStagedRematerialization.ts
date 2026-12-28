import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type { ContainerGrantPrincipalHead } from "@tearleads/crypto";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import {
  loadStagedCarriedRekeyPrelockScope,
  promoteStagedCarriedRekeysForPrincipalPolicyInTransaction,
} from "../containers/carriedRekeyStages";
import { ContainerMutationError } from "../containers/mutations/errors";
import { withDeferredCarriedRekeyCapCheck } from "../containers/mutations/shared/carriedRekeyCap";
import { assertGrantedPathsCurrentBelowRotations } from "../containers/mutations/shared/grantedPathCurrency";
import { prelockKnownContainerMutationBatchScope } from "../containers/mutations/shared/mutationRunner";
import type {
  ContainerMutationContext,
  MutateContainerInput,
} from "../containers/mutations/types";
import { createContainerWriterProjectionContext } from "../containers/writerProjection";
import { storeInterleavedMutationAcknowledgements } from "./principalPolicyMutationAcknowledgements";
import { PrincipalPolicyError } from "./shared";

function collectInlineGroupIds(
  inputs: readonly MutateContainerInput[],
  principalId: string,
): string[] {
  const groupIds = new Set<string>([principalId]);
  for (const input of inputs) {
    for (const ref of input.request.principalPolicyRefs) {
      if (ref.principalType === "group") {
        groupIds.add(ref.principalId);
      }
    }
  }
  return [...groupIds];
}

export async function applyStagedPrincipalRematerializations(input: {
  readonly carriedRekeyStageId: string;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly listUnresolved: () => Promise<readonly unknown[]>;
  readonly mutationInputs: readonly MutateContainerInput[];
  readonly nextHead: ContainerGrantPrincipalHead;
  readonly organizationId: string;
  readonly requiredContainerIds: ReadonlySet<string>;
  readonly rotatedContainerIds: readonly string[];
  readonly userId: string;
}): Promise<ContainerMutationResponse[]> {
  if (input.rotatedContainerIds.length === 0) {
    throw new PrincipalPolicyError(
      "Principal policy carries descendant rekeys without a rotation",
      409,
    );
  }
  const stageScope = await loadStagedCarriedRekeyPrelockScope(input.executor, {
    expectedTarget: {
      organizationId: input.organizationId,
      targetKind: "principal_policy",
      targetPrincipalId: input.nextHead.principalId,
    },
    ownerUserId: input.userId,
    stageId: input.carriedRekeyStageId,
  });
  const groupIds = [
    ...new Set([
      ...collectInlineGroupIds(
        input.mutationInputs,
        input.nextHead.principalId,
      ),
      ...stageScope.groupIds,
    ]),
  ];

  const appliedItems = await withDeferredCarriedRekeyCapCheck(
    input.executor,
    input.organizationId,
    async (deferCarriedRekeyCapCheck) => {
      const context: ContainerMutationContext = {
        deferCarriedRekeyCapCheck,
        executor: input.executor,
        mutatingGroupPrincipalId: input.nextHead.principalId,
        manifestHeadByContainerId: new Map(),
        verifiedManifestByHash: new Map(),
        writerProjectionContext: createContainerWriterProjectionContext(
          input.executor,
        ),
      };
      await prelockKnownContainerMutationBatchScope(context, {
        groupIds,
        organizationIds: [input.organizationId],
      });
      const { appliedItems: items } =
        await promoteStagedCarriedRekeysForPrincipalPolicyInTransaction({
          context,
          executor: input.executor,
          fingerprint: input.fingerprint,
          inlineInputs: input.mutationInputs,
          organizationId: input.organizationId,
          principalId: input.nextHead.principalId,
          requiredContainerIds: input.requiredContainerIds,
          rotatedContainerIds: input.rotatedContainerIds,
          stageId: input.carriedRekeyStageId,
          userId: input.userId,
        });
      return items;
    },
  );

  if ((await input.listUnresolved()).length > 0) {
    throw new ContainerMutationError(
      "Principal policy left stale container grants",
      409,
    );
  }
  await assertGrantedPathsCurrentBelowRotations({
    executor: input.executor,
    rotated: appliedItems
      .filter((item) => item.expectedEventType !== "container.grant")
      .map((item) => item.response),
  });
  await storeInterleavedMutationAcknowledgements({
    carriedRekeyStageId: input.carriedRekeyStageId,
    entries: appliedItems,
    executor: input.executor,
    inlineRequests: input.mutationInputs.map((entry) => entry.request),
    nextHead: input.nextHead,
  });
  return appliedItems.map((item) => item.response);
}
