import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerCreateWithMetadataDocumentRequest } from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { locallyAcknowledgedContainerMutationHead } from "../../../../data/containers/shared/mutationAcknowledgement";
import {
  isContainerManifestAlreadyExistsConflict,
  isContainerSystemSlotTakenFailure,
} from "../../../../data/containers/shared/mutationFailures";
import type { ContainerMutationSubmitFailure } from "../../../../data/containers/shared/types";
import {
  acknowledgedDocumentCreate,
  persistedDocumentStateFromAcknowledgement,
} from "../../../../data/documents/shared/responses";
import { locallyAcknowledgedDocumentHead } from "../../../../data/documents/shared/sync/mutationAcknowledgement";
import type { ProjectionUserKeyResolver } from "../../../../data/keyingProjectionVerification";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  type buildMaterializedContainerCreatePlan,
  signedContainerMetadataDocumentId,
} from "../../../containers";
import { repairContainerCreateFailure } from "../../../containers/child/create/createSubmission";
import {
  type buildMaterializedDocumentCreatePlan,
  resolveDocumentCreateAuthor,
} from "../../../documents";
import {
  buildDocumentCreateSeedRequest,
  documentCreateSeed,
  documentCreateSeedFits,
} from "../../../documents/sync/initialSync";
import { PrincipalPolicyRepairBudget } from "../../../principals/policyRepairBudget";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../../shared/runtimeInput";
import { readContainerWriterProjection } from "../projectionCache";
import type {
  ContainerWorkflowRuntime,
  CreatedRemoteContainerState,
} from "../types";
import { settleTerminalCreateFailure } from "./createTerminalFailure";
import {
  buildContainerWithMetadataPlans,
  type ContainerWithMetadataPlanInput,
} from "./createWithMetadataPlan";
import { seedChildContainerWithMetadata } from "./createWithMetadataSeed";

/**
 * Sentinel for a lost-response retry whose manifest already exists remotely.
 * Callers avoid a duplicate; the next parent hydration settles local state.
 */
export const CONTAINER_ALREADY_COMMITTED = Symbol("containerAlreadyCommitted");
export type ContainerAlreadyCommitted = typeof CONTAINER_ALREADY_COMMITTED;
/** The organization already holds the create's system slot. */
export const CONTAINER_SYSTEM_SLOT_TAKEN = Symbol("containerSystemSlotTaken");
/** A remote create's outcome; `null` when it was refused or not sent. */
export type RemoteContainerCreateResult =
  | CreatedRemoteContainerState
  | ContainerAlreadyCommitted
  | typeof CONTAINER_SYSTEM_SLOT_TAKEN
  | null;

async function submitContainerWithMetadataDocument(input: {
  readonly organizationId: string;
  readonly request: ContainerCreateWithMetadataDocumentRequest;
  readonly runtime: ContainerWorkflowRuntime;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly response: ContainerCreateWithMetadataDocumentResponse;
    }
  | ContainerMutationSubmitFailure
  | null
> {
  if (input.stillCurrent?.() === false) return null;
  const { apiClient } = input.runtime;
  const result = await apiClient.createContainerWithMetadataDocumentResult(
    input.request,
    {
      expectedPaymentRequiredOrganizationId: input.organizationId,
      reportErrors: false,
      // A signed create must not renew or replay for a retired caller.
      stillCurrent: input.stillCurrent,
    },
  );
  return result.ok ? { ok: true, response: result.data } : result;
}

async function acknowledgeContainerWithMetadata(input: {
  containerPlan: Parameters<
    typeof locallyAcknowledgedContainerMutationHead
  >[0]["plan"];
  execSql: ExecSql;
  metadataDocumentPlan: Parameters<typeof acknowledgedDocumentCreate>[0];
  response: ContainerCreateWithMetadataDocumentResponse;
  stillCurrent?: (() => boolean) | undefined;
}) {
  const metadataDocument = acknowledgedDocumentCreate(
    input.metadataDocumentPlan,
    input.response.metadataDocument,
  );
  const containerHead = await locallyAcknowledgedContainerMutationHead({
    plan: input.containerPlan,
    response: input.response.container,
  });
  await new KeyingCheckpointRepository(
    input.execSql,
  ).advanceLocallyAcknowledgedAccessManifestHeadsAtomically({
    heads: [
      containerHead,
      await locallyAcknowledgedDocumentHead(
        input.metadataDocumentPlan,
        input.response.metadataDocument.bundleDigest,
      ),
    ],
    stillCurrent: input.stillCurrent,
  });
  return metadataDocument;
}

/** The seed the create committed, if the response accepted it. */
function committedMetadataSeed(
  response: ContainerCreateWithMetadataDocumentResponse,
  seedUpdateId: string | undefined,
): CreatedRemoteContainerState["metadataSeed"] {
  const seed = response.metadataDocument.initialSync;
  return seedUpdateId && seed?.acceptedOutgoingUpdateIds.includes(seedUpdateId)
    ? { commitLsn: seed.commitLsn, updateId: seedUpdateId }
    : undefined;
}

async function settleContainerWithMetadataCreate(input: {
  readonly childProjection: ContainerWriterProjectionResponse;
  readonly containerPlan: Awaited<
    ReturnType<typeof buildMaterializedContainerCreatePlan>
  >;
  readonly execSql: ExecSql;
  readonly metadataDocumentPlan: Awaited<
    ReturnType<typeof buildMaterializedDocumentCreatePlan>
  >;
  readonly response: ContainerCreateWithMetadataDocumentResponse;
  readonly runtime: ContainerWorkflowRuntime;
  readonly seedUpdateId?: string | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<{
  readonly ok: true;
  readonly state: CreatedRemoteContainerState;
} | null> {
  if (
    input.response.container.containerId !==
    input.containerPlan.plan.containerId
  ) {
    throw new Error("Container metadata create response container mismatch");
  }
  // The acknowledgement echoed the signed parent, which a child always names.
  const parentId = input.containerPlan.plan.state.parentContainerId;
  if (parentId === null) {
    throw new Error("A container create must commit under a parent");
  }
  // The acknowledgement carries no state: the metadata document is the one
  // this client signed into the container, matched by the manifest hash.
  const metadataDocumentId = signedContainerMetadataDocumentId(
    input.containerPlan.plan,
  );
  if (
    metadataDocumentId !== input.containerPlan.plan.metadataDocumentId ||
    input.response.metadataDocument.id !==
      input.metadataDocumentPlan.plan.documentId
  ) {
    throw new Error("Container metadata create response document mismatch");
  }
  const metadataDocument = await acknowledgeContainerWithMetadata({
    containerPlan: input.containerPlan.plan,
    execSql: input.execSql,
    metadataDocumentPlan: input.metadataDocumentPlan.plan,
    response: input.response,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  const created = await seedChildContainerWithMetadata({
    childProjection: input.childProjection,
    containerPlan: input.containerPlan,
    execSql: input.execSql,
    metadataDocument,
    metadataDocumentId,
    parentId,
    response: input.response,
    runtime: input.runtime,
    stillCurrent: input.stillCurrent,
  });
  if (!created) return null;
  const metadataSeed = committedMetadataSeed(
    input.response,
    input.seedUpdateId,
  );
  return {
    ok: true,
    state: {
      ...created,
      ...(metadataSeed ? { metadataSeed } : {}),
      persistedMetadataState:
        persistedDocumentStateFromAcknowledgement(metadataDocument),
    },
  };
}

async function createRemoteContainerWithMetadataDocumentAttempt(
  input: ContainerWithMetadataPlanInput,
): Promise<
  | {
      readonly ok: true;
      readonly state: CreatedRemoteContainerState;
    }
  | ContainerMutationSubmitFailure
  | null
> {
  const execSql = input.runtime.infra.execSql;
  const plans = await buildContainerWithMetadataPlans(input);
  if (!plans) return null;
  const { containerPlan, childProjection, metadataDocumentPlan } = plans;
  const request = {
    systemSlot: input.systemSlot ?? null,
    container: containerPlan.plan.request,
    metadataDocument: metadataDocumentPlan.plan.request,
  };
  const submitRequest = (body: ContainerCreateWithMetadataDocumentRequest) =>
    submitContainerWithMetadataDocument({
      organizationId: containerPlan.plan.state.organizationId,
      request: body,
      runtime: input.runtime,
      stillCurrent: input.stillCurrent,
    });
  const seed = input.metadataSeedUpdate
    ? await buildDocumentCreateSeedRequest({
        author: input.author,
        containerProjection: childProjection,
        materializedDocument: metadataDocumentPlan,
        pendingUpdate: input.metadataSeedUpdate,
      })
    : null;
  let submitted: Awaited<ReturnType<typeof submitRequest>> = null;
  if (seed && documentCreateSeedFits(request.metadataDocument, seed)) {
    submitted = await submitRequest({
      ...request,
      initialMetadataSync: documentCreateSeed(seed),
    });
    if (!submitted) return null;
  }
  // A seed only saves the first metadata sync: a refused seeded create falls
  // back to the plain create once, so the row syncs as before, and its failures
  // take the ordinary repair path. A lost response is adopted directly, as a
  // plain create's would be, and a taken system slot refuses both alike.
  const seeded = submitted?.ok === true;
  if (
    !submitted ||
    (!submitted.ok &&
      !isContainerManifestAlreadyExistsConflict(submitted) &&
      !isContainerSystemSlotTakenFailure(submitted))
  ) {
    submitted = await submitRequest(request);
  }
  if (!submitted?.ok) {
    return submitted;
  }
  return settleContainerWithMetadataCreate({
    childProjection,
    containerPlan,
    execSql,
    metadataDocumentPlan,
    response: submitted.response,
    runtime: input.runtime,
    seedUpdateId: seeded ? input.metadataSeedUpdate?.id : undefined,
    stillCurrent: input.stillCurrent,
  });
}

async function createContainerWithMetadataWithRepairs(
  input: Parameters<
    typeof createRemoteContainerWithMetadataDocumentAttempt
  >[0] & {
    readonly onFailure?:
      | ((failure: {
          readonly code?: string | undefined;
          readonly message: string;
          readonly status: number | null;
        }) => void)
      | undefined;
    readonly parentContainerId: string;
  },
): Promise<RemoteContainerCreateResult> {
  const { apiClient } = input.runtime;
  let parentProjection = input.parentProjection;
  const repairState = {
    didRepairStaleParent: false,
    policyRepairs: new PrincipalPolicyRepairBudget(),
  };
  for (;;) {
    const submitted = await createRemoteContainerWithMetadataDocumentAttempt({
      ...input,
      parentProjection,
    });
    if (!submitted) {
      return null;
    }
    if (submitted.ok) {
      return submitted.state;
    }
    const repair = await repairContainerCreateFailure({
      apiClient,
      failure: submitted,
      parentContainerId: input.parentContainerId,
      parentProjection,
      state: repairState,
      warmReferencedPrincipalPolicies:
        input.runtime.principalPolicies.createWarmer({
          operation: input.policyOperation,
        }),
      stillCurrent: input.stillCurrent,
    });
    if (repair.kind === "retry") {
      parentProjection = repair.parentProjection;
      continue;
    }
    if (repair.kind === "unavailable") return null;
    const settled = settleTerminalCreateFailure(submitted, input.stillCurrent);
    if (settled === "committed") return CONTAINER_ALREADY_COMMITTED;
    if (settled === "slot-taken") return CONTAINER_SYSTEM_SLOT_TAKEN;
    if (input.stillCurrent?.() !== false) {
      input.onFailure?.({
        code: submitted.code,
        message: submitted.message,
        status: submitted.status,
      });
    }
    return null;
  }
}

export async function createRemoteContainerWithMetadataDocument(input: {
  systemSlot?: ContainerSystemSlot | null | undefined;
  containerId: string;
  metadataSeedUpdate?: ContainerWithMetadataPlanInput["metadataSeedUpdate"];
  onFailure?:
    | ((failure: {
        readonly code?: string | undefined;
        readonly message: string;
        readonly status: number | null;
      }) => void)
    | undefined;
  parentContainerId: string;
  parentProjection?: ContainerWriterProjectionResponse | undefined;
  policyOperation?: ContainerWithMetadataPlanInput["policyOperation"];
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  runtime: ContainerWorkflowRuntime;
  stillCurrent?: (() => boolean) | undefined;
}): Promise<RemoteContainerCreateResult> {
  const author = resolveDocumentCreateAuthor(input.runtime);
  const { apiClient } = input.runtime;
  const parentSecretKey = unwrapSecretKeysFromRuntimeCrypto(
    input.runtime.crypto,
  );
  if (!author || !parentSecretKey) {
    input.runtime.util.log(
      "Container contents: skipped container create because the writer context is unavailable.",
    );
    return null;
  }

  const parentProjection =
    input.parentProjection ??
    (await readContainerWriterProjection(
      apiClient,
      input.parentContainerId,
      input.stillCurrent,
      input.onFailure,
    ));
  if (!parentProjection) {
    return null;
  }

  const containerEventId = crypto.randomUUID();
  const containerKey = crypto.getRandomValues(new Uint8Array(32));
  const containerSignedAt = new Date().toISOString();
  const metadataContentKey = crypto.getRandomValues(new Uint8Array(32));
  const metadataEventId = crypto.randomUUID();
  const metadataSignedAt = new Date().toISOString();
  return createContainerWithMetadataWithRepairs({
    author,
    containerEventId,
    containerId: input.containerId,
    containerKey,
    containerSignedAt,
    metadataContentKey,
    metadataEventId,
    metadataSeedUpdate: input.metadataSeedUpdate,
    metadataSignedAt,
    onFailure: input.onFailure,
    parentContainerId: input.parentContainerId,
    parentProjection,
    parentSecretKey,
    policyOperation: input.policyOperation,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    runtime: input.runtime,
    stillCurrent: input.stillCurrent,
    systemSlot: input.systemSlot,
  });
}
