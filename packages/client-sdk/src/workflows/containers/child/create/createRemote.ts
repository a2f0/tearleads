import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { locallyAcknowledgedContainerMutationHead } from "../../../../data/containers/shared/mutationAcknowledgement";
import type {
  ContainerCreateApi,
  ContainerMutationAuthor,
  CreateRemoteContainerResult,
} from "../../../../data/containers/shared/types";
import { buildDocumentCreatePlan } from "../../../../data/documents/shared/events";
import { wrapDocumentContentKeyForCreate } from "../../../../data/documents/shared/projection";
import { acknowledgedDocumentCreate } from "../../../../data/documents/shared/responses";
import { deriveDocumentContentKeyCommitment } from "../../../../data/documents/shared/sync/contentKeyCommitment";
import { locallyAcknowledgedDocumentHead } from "../../../../data/documents/shared/sync/mutationAcknowledgement";
import {
  nullOnProjectionVerificationCancellation,
  type ProjectionUserKeyResolver,
  type ReferencedPrincipalPolicyWarmer,
  requireProjectionUserKeyResolver,
} from "../../../../data/keyingProjectionVerification";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { UnwrapSecretKey } from "../../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import { PrincipalPolicyRepairBudget } from "../../../principals/policyRepairBudget";
import type { ContainerMutationCollaborators } from "../../containerMutationCollaborators";
import { signedContainerMetadataDocumentId } from "../../mutationResponse";
import { childContainerWriterProjectionFromCreatePlan } from "./createProjection";
import {
  type ContainerCreateRepairState,
  repairContainerCreateFailure,
} from "./createSubmission";
import { buildMaterializedContainerCreatePlan } from "./index";

export interface RemoteContainerCreateRequest {
  author: ContainerMutationAuthor;
  containerId?: string | undefined;
  containerKey?: Uint8Array | undefined;
  containerKeyEpochId?: string | undefined;
  eventId?: string | undefined;
  metadataDocumentId?: string | undefined;
  parentContainerId: string;
  parentProjection?: ContainerWriterProjectionResponse | undefined;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

interface RemoteContainerCreateInput extends RemoteContainerCreateRequest {
  apiClient: ContainerCreateApi;
  execSql: ExecSql;
  parentSecretKey: UnwrapSecretKey;
}

async function buildMetadataDocumentPlanForCreate(input: {
  readonly materializedPlan: Awaited<
    ReturnType<typeof buildMaterializedContainerCreatePlan>
  >;
  readonly metadataContentKey: Uint8Array;
  readonly metadataEventId: string;
  readonly parentProjection: ContainerWriterProjectionResponse;
  readonly request: RemoteContainerCreateInput;
  readonly signedAt: string;
}) {
  const childProjection = childContainerWriterProjectionFromCreatePlan({
    materializedPlan: input.materializedPlan,
    parentProjection: input.parentProjection,
  });
  const metadataTargetEnvelopes = await wrapDocumentContentKeyForCreate({
    contentKey: input.metadataContentKey,
    contentKeyEpoch: 1,
    documentId: input.materializedPlan.plan.metadataDocumentId,
    execSql: input.request.execSql,
    knownContainerKeks: new Map([
      [
        input.materializedPlan.plan.containerKeyEpochId,
        input.materializedPlan.containerKey,
      ],
    ]),
    projection: childProjection,
    secretKey: input.request.parentSecretKey,
    stillCurrent: input.request.stillCurrent,
    trustedLocalProjection: true,
  });
  return buildDocumentCreatePlan({
    author: input.request.author,
    containerProjection: childProjection,
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey: input.metadataContentKey,
      contentKeyEpoch: 1,
      documentId: input.materializedPlan.plan.metadataDocumentId,
    }),
    contentKeyEpoch: 1,
    documentId: input.materializedPlan.plan.metadataDocumentId,
    eventId: input.metadataEventId,
    signedAt: input.signedAt,
    targetEnvelopes: metadataTargetEnvelopes,
  });
}

async function verifyAndAcknowledgeCreateResponse(input: {
  readonly execSql: ExecSql;
  readonly materializedPlan: Awaited<
    ReturnType<typeof buildMaterializedContainerCreatePlan>
  >;
  readonly metadataDocumentPlan: Awaited<
    ReturnType<typeof buildMetadataDocumentPlanForCreate>
  >;
  readonly response: ContainerCreateWithMetadataDocumentResponse;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<boolean> {
  const { materializedPlan, metadataDocumentPlan, response } = input;
  if (response.container.containerId !== materializedPlan.plan.containerId) {
    throw new Error("Container metadata create response container mismatch");
  }
  if (materializedPlan.plan.state.parentContainerId === null) {
    throw new Error("A container create must commit under a parent");
  }
  const metadataDocumentId = signedContainerMetadataDocumentId(
    materializedPlan.plan,
  );
  if (
    metadataDocumentId !== materializedPlan.plan.metadataDocumentId ||
    response.metadataDocument.id !== metadataDocumentPlan.documentId
  ) {
    throw new Error("Container metadata create response document mismatch");
  }
  acknowledgedDocumentCreate(metadataDocumentPlan, response.metadataDocument);
  const containerHead = await locallyAcknowledgedContainerMutationHead({
    plan: materializedPlan.plan,
    response: response.container,
  });
  const metadataHead = await locallyAcknowledgedDocumentHead(
    metadataDocumentPlan,
    response.metadataDocument.bundleDigest,
  );
  return new KeyingCheckpointRepository(
    input.execSql,
  ).advanceLocallyAcknowledgedAccessManifestHeadsAtomically({
    heads: [containerHead, metadataHead],
    stillCurrent: input.stillCurrent,
  });
}

async function createRemoteContainerWithRepairs(input: {
  readonly containerId: string;
  readonly containerKey: Uint8Array;
  readonly eventId: string;
  readonly metadataContentKey: Uint8Array;
  readonly metadataDocumentId: string;
  readonly metadataEventId: string;
  readonly parentProjection: ContainerWriterProjectionResponse;
  readonly request: RemoteContainerCreateInput;
  readonly resolveProjectionUserKey: ProjectionUserKeyResolver;
  readonly signedAt: string;
}): Promise<{
  readonly acknowledged: boolean;
  readonly result: CreateRemoteContainerResult;
} | null> {
  let parentProjection = input.parentProjection;
  const repairState: ContainerCreateRepairState = {
    didRepairStaleParent: false,
    policyRepairs: new PrincipalPolicyRepairBudget(),
  };
  for (;;) {
    const materializedPlan = await buildMaterializedContainerCreatePlan({
      author: input.request.author,
      containerId: input.containerId,
      containerKey: input.containerKey,
      containerKeyEpochId: input.request.containerKeyEpochId,
      eventId: input.eventId,
      execSql: input.request.execSql,
      metadataDocumentId: input.metadataDocumentId,
      parentProjection,
      parentSecretKey: input.request.parentSecretKey,
      resolveProjectionUserKey: input.resolveProjectionUserKey,
      signedAt: input.signedAt,
      stillCurrent: input.request.stillCurrent,
      warmReferencedPrincipalPolicies:
        input.request.warmReferencedPrincipalPolicies,
    });
    const metadataDocumentPlan = await buildMetadataDocumentPlanForCreate({
      materializedPlan,
      metadataContentKey: input.metadataContentKey,
      metadataEventId: input.metadataEventId,
      parentProjection,
      request: input.request,
      signedAt: input.signedAt,
    });
    if (input.request.stillCurrent?.() === false) return null;
    const submitted =
      await input.request.apiClient.createContainerWithMetadataDocumentResult(
        {
          container: materializedPlan.plan.request,
          metadataDocument: metadataDocumentPlan.request,
        },
        {
          expectedPaymentRequiredOrganizationId:
            materializedPlan.plan.state.organizationId,
          reportErrors: false,
          // A signed create must not renew or replay for a retired caller.
          stillCurrent: input.request.stillCurrent,
        },
      );
    if (!submitted.ok) {
      const repair = await repairContainerCreateFailure({
        apiClient: input.request.apiClient,
        failure: submitted,
        parentContainerId: input.request.parentContainerId,
        parentProjection,
        state: repairState,
        warmReferencedPrincipalPolicies:
          input.request.warmReferencedPrincipalPolicies,
        stillCurrent: input.request.stillCurrent,
      });
      if (repair.kind === "retry") {
        parentProjection = repair.parentProjection;
        continue;
      }
      if (repair.kind === "unavailable") {
        return null;
      }
      submitted.report();
      return null;
    }
    const acknowledged = await verifyAndAcknowledgeCreateResponse({
      execSql: input.request.execSql,
      materializedPlan,
      metadataDocumentPlan,
      response: submitted.data,
      stillCurrent: input.request.stillCurrent,
    });
    return {
      acknowledged,
      result: {
        containerKey: materializedPlan.containerKey,
        containerId: submitted.data.container.containerId,
        metadataDocumentId: materializedPlan.plan.metadataDocumentId,
        plan: materializedPlan.plan,
        response: submitted.data.container,
      },
    };
  }
}

export async function createRemoteContainer(
  collaborators: Pick<
    ContainerMutationCollaborators<ContainerCreateApi>,
    "api" | "encapsulationSecretKey" | "execSql"
  >,
  request: RemoteContainerCreateRequest,
): Promise<CreateRemoteContainerResult | null> {
  const input: RemoteContainerCreateInput = {
    ...request,
    apiClient: collaborators.api,
    execSql: collaborators.execSql,
    parentSecretKey: collaborators.encapsulationSecretKey,
  };
  const resolveProjectionUserKey = requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Remote container create",
  );
  const parentProjection =
    input.parentProjection ??
    (await input.apiClient.getContainerWriterProjection(
      input.parentContainerId,
      { stillCurrent: input.stillCurrent },
    ));
  if (!parentProjection) {
    return null;
  }
  const outcome = await nullOnProjectionVerificationCancellation(() =>
    createRemoteContainerWithRepairs({
      containerId: input.containerId ?? crypto.randomUUID(),
      containerKey:
        input.containerKey ?? crypto.getRandomValues(new Uint8Array(32)),
      eventId: input.eventId ?? crypto.randomUUID(),
      metadataContentKey: crypto.getRandomValues(new Uint8Array(32)),
      metadataDocumentId: input.metadataDocumentId ?? crypto.randomUUID(),
      metadataEventId: crypto.randomUUID(),
      parentProjection,
      request: input,
      resolveProjectionUserKey,
      signedAt: input.signedAt ?? new Date().toISOString(),
    }),
  );
  return outcome?.acknowledged && input.stillCurrent?.() !== false
    ? outcome.result
    : null;
}
