import type {
  ContainerWriterProjectionResponse,
  DocumentCreateResponse,
} from "@tearleads/validators/response";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import type { ProjectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  acknowledgedDocumentCreate,
  persistedDocumentStateFromAcknowledgement,
} from "../../../data/documents/shared/responses";
import { acknowledgeDocumentMutation } from "../../../data/documents/shared/sync/mutationAcknowledgement";
import type {
  CreateRemoteDocumentResult,
  DocumentCreateApi,
  DocumentCreateAuthor,
  MaterializedDocumentCreatePlan,
} from "../../../data/documents/shared/types";
import type { ProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";
import { nullOnProjectionVerificationCancellation } from "../../../data/keyingProjectionVerification/types";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { WorkflowRuntimeUtilInput } from "../../shared/runtimeInput";
import { adoptExistingRemoteDocument } from "./createAdoption";
import {
  createdDocumentHead,
  primeCreatedDocumentDiscoveryHead,
  readCreatedDocumentHeadFence,
} from "./createDiscoveryHead";
import { documentWriterProjectionFromCreateResponse } from "./createProjection";
import type { DocumentCreateTerminalFailureHandler } from "./createProjectionFetch";
import type { DocumentSubmissionRequest } from "./remoteDocumentCreateRequest";

/** A strict importer can only proceed after its exact birth update is acknowledged. */
export function assertRequiredSeedAcknowledged(
  request: DocumentSubmissionRequest,
  created: CreateRemoteDocumentResult | null,
) {
  if (!request.requireSeededCreate) return;
  const accepted = created?.response?.initialSync?.acceptedOutgoingUpdateIds;
  if (!request.seedUpdate || !accepted?.includes(request.seedUpdate.id))
    throw new Error(
      "The server did not acknowledge the initial document content.",
    );
}

/** A matched acknowledgement remains committed if authorization evidence races. */
export async function acknowledgeRemoteDocumentCreate(
  input: {
    readonly apiClient: DocumentCreateApi;
    readonly author: DocumentCreateAuthor;
    readonly containerProjection: ContainerWriterProjectionResponse;
    readonly execSql: ExecSql;
    readonly logError?: WorkflowRuntimeUtilInput["logError"] | undefined;
    readonly materializedPlan: MaterializedDocumentCreatePlan;
    /** Told when the recovery read of the committed document is refused. */
    readonly onTerminalSubmitFailure?:
      | DocumentCreateTerminalFailureHandler
      | undefined;
    readonly resolveProjectionUserKey: ProjectionUserKeyResolver;
    readonly response: DocumentCreateResponse;
    readonly targetSecretKey: UnwrapSecretKey;
  } & ProjectionVerificationOptions,
): Promise<CreateRemoteDocumentResult | null> {
  const { materializedPlan, response } = input;
  const acknowledged = acknowledgedDocumentCreate(
    materializedPlan.plan,
    response,
  );
  const persistedState =
    persistedDocumentStateFromAcknowledgement(acknowledged);
  // Before the acknowledgement's first write, so a reset that evicts the
  // head cache while it is applied keeps the head out.
  const headFence = await readCreatedDocumentHeadFence(
    input.execSql,
    input.logError,
  );
  await acknowledgeDocumentMutation({
    bundleDigest: response.bundleDigest,
    execSql: input.execSql,
    plan: materializedPlan.plan,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  const writerProjection = documentWriterProjectionFromCreateResponse({
    containerProjection: input.containerProjection,
    response: acknowledged,
  });
  try {
    const targets = await nullOnProjectionVerificationCancellation(() =>
      assertDocumentWriterProjectionConsistent(writerProjection, input),
    );
    if (!targets || input.stillCurrent?.() === false) return null;
  } catch (error) {
    if (!(error instanceof ProjectionDependencyUnavailableError)) throw error;
    // A principal pin can advance while POST is in flight. Recover the already
    // committed document from fresh evidence, without submitting another create.
    // The adoption path still verifies its author, scope, chain and key binding.
    const recovered = await nullOnProjectionVerificationCancellation(() =>
      adoptExistingRemoteDocument({
        ...input,
        documentId: response.id,
        expectedContainerId: input.containerProjection.containerId,
        expectedOrganizationId: input.containerProjection.organizationId,
        expectedSignerUserId: input.author.signerUserId,
      }),
    );
    return recovered && response.initialSync
      ? { ...recovered, response }
      : recovered;
  }
  await primeCreatedDocumentDiscoveryHead({
    execSql: input.execSql,
    fence: headFence,
    head: createdDocumentHead(materializedPlan.plan),
    logError: input.logError,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  input.apiClient.primeDocumentWriterProjection(response.id, writerProjection);
  return {
    contentKey: materializedPlan.contentKey,
    documentId: response.id,
    persistedState,
    plan: materializedPlan.plan,
    response,
    writerProjection,
  };
}
