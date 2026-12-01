import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { assertOrganizationTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import {
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjection,
  resolveContainerAccessProjectionBatch,
} from "../containers/writerProjection";
import { loadCurrentDocumentManifestBundle } from "../documents/documentManifestBundle";
import { loadAuthorizedDocumentPurgeEvent } from "../documents/mutations/documentPurgeEventAccess";
import { DocumentMutationError } from "../documents/mutations/errors";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "../documents/storedDocumentManifestVerification";
import { DocumentWriterProjectionError } from "../documents/writerProjectionError";
import { requireDirectOrganizationAccess } from "../organizations/access";
import type { ProjectionPolicyHistoryScope } from "./projectionPolicyHistoryGrant";
import { PrincipalPolicyError } from "./shared";

async function assertPurgeAccess(
  executor: DatabaseSession,
  scope: ProjectionPolicyHistoryScope,
): Promise<void> {
  try {
    const { event } = await loadAuthorizedDocumentPurgeEvent({
      executor,
      documentId: scope.objectId,
      userId: scope.userId,
    });
    if (event.event.organizationId !== scope.organizationId)
      throw new PrincipalPolicyError("Purge history organization differs", 403);
  } catch (error) {
    if (error instanceof DocumentMutationError)
      throw new PrincipalPolicyError(error.message, error.status);
    throw error;
  }
}

async function assertSingleContainerAccess(
  executor: DatabaseSession,
  context: ContainerWriterProjectionContext,
  scope: ProjectionPolicyHistoryScope,
): Promise<void> {
  const access = await resolveContainerAccessProjection({
    containerId: scope.objectId,
    context,
    executor,
    minimumAccessLevel: "read",
    userId: scope.userId,
  });
  if (
    access.verifiedPath.at(-1)?.state.organizationId !== scope.organizationId
  ) {
    throw new PrincipalPolicyError(
      "Projection policy history access denied",
      403,
    );
  }
}

async function assertContainerScopeAccess(
  executor: DatabaseSession,
  context: ContainerWriterProjectionContext,
  scope: ProjectionPolicyHistoryScope,
): Promise<void> {
  if (!scope.additionalObjectIds || scope.additionalObjectIds.length === 0) {
    return assertSingleContainerAccess(executor, context, scope);
  }
  const containerIds = [scope.objectId, ...scope.additionalObjectIds];
  const candidates = await resolveContainerAccessProjectionBatch({
    containerIds,
    context,
    executor,
    minimumAccessLevel: "read",
    userId: scope.userId,
  });
  let nonAccessFailure: unknown;
  for (const candidate of candidates.values()) {
    if (
      candidate.status === "fulfilled" &&
      candidate.value.verifiedPath.at(-1)?.state.organizationId ===
        scope.organizationId
    ) {
      return;
    }
    if (
      candidate.status === "rejected" &&
      !(
        candidate.reason instanceof ContainerWriterProjectionError &&
        (candidate.reason.status === 403 || candidate.reason.status === 404)
      )
    ) {
      nonAccessFailure ??= candidate.reason;
    }
  }
  if (nonAccessFailure) throw nonAccessFailure;
  throw new PrincipalPolicyError(
    "Projection policy history access denied",
    403,
  );
}

async function assertSingleDocumentAccess(
  executor: DatabaseSession,
  context: ContainerWriterProjectionContext,
  documentId: string,
  organizationId: string,
  userId: string,
): Promise<void> {
  const bundle = await loadCurrentDocumentManifestBundle(
    executor,
    documentId,
    context.verificationMarkers,
  );
  const manifest = await verifyStoredDocumentManifest({
    bundle,
    containerContext: context,
  });
  if (manifest.state.organizationId !== organizationId) {
    throw new PrincipalPolicyError(
      "Projection policy history access denied",
      403,
    );
  }
  const candidates = await resolveContainerAccessProjectionBatch({
    containerIds: manifest.state.linkedContainerIds,
    context,
    executor,
    minimumAccessLevel: "read",
    userId,
  });
  for (const candidate of candidates.values()) {
    if (
      candidate.status === "rejected" &&
      !(
        candidate.reason instanceof ContainerWriterProjectionError &&
        candidate.reason.status === 403
      )
    ) {
      throw candidate.reason;
    }
  }
  if (
    ![...candidates.values()].some(
      (candidate) =>
        candidate.status === "fulfilled" &&
        candidate.value.verifiedPath.at(-1)?.state.organizationId ===
          organizationId,
    )
  ) {
    throw new PrincipalPolicyError(
      "Projection policy history access denied",
      403,
    );
  }
}

function isSkippableMultiDocumentError(error: unknown): boolean {
  return (
    error instanceof StoredDocumentManifestError ||
    (error instanceof PrincipalPolicyError && error.status === 403) ||
    (error instanceof DocumentWriterProjectionError &&
      (error.status === 403 || error.status === 404)) ||
    (error instanceof ContainerWriterProjectionError &&
      (error.status === 403 || error.status === 404))
  );
}

async function assertDocumentScopeAccess(
  executor: DatabaseSession,
  context: ContainerWriterProjectionContext,
  scope: ProjectionPolicyHistoryScope,
): Promise<void> {
  if (!scope.additionalObjectIds || scope.additionalObjectIds.length === 0) {
    return assertSingleDocumentAccess(
      executor,
      context,
      scope.objectId,
      scope.organizationId,
      scope.userId,
    );
  }
  const documentIds = [scope.objectId, ...scope.additionalObjectIds];
  for (const documentId of documentIds) {
    try {
      await assertSingleDocumentAccess(
        executor,
        context,
        documentId,
        scope.organizationId,
        scope.userId,
      );
      return;
    } catch (error) {
      if (isSkippableMultiDocumentError(error)) continue;
      throw error;
    }
  }
  throw new PrincipalPolicyError(
    "Projection policy history access denied",
    403,
  );
}

/** Read capabilities pin historical evidence, but do not freeze the reader's access. */
export async function assertProjectionPolicyHistoryAccess(
  executor: DatabaseSession,
  scope: ProjectionPolicyHistoryScope,
): Promise<void> {
  assertOrganizationTwoFactorStanding(scope.organizationId);
  if (scope.objectKind === "organization") {
    if (scope.objectId !== scope.organizationId)
      throw new PrincipalPolicyError("Organization history scope differs", 403);
    await requireDirectOrganizationAccess({
      executor,
      organizationId: scope.organizationId,
      userId: scope.userId,
    });
    return;
  }
  if (scope.objectKind === "document-purge")
    return assertPurgeAccess(executor, scope);
  const context = createContainerWriterProjectionContext(executor);
  if (scope.objectKind === "container") {
    return assertContainerScopeAccess(executor, context, scope);
  }
  return assertDocumentScopeAccess(executor, context, scope);
}
