import { KeyingVerificationError } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { ProjectionUserKeyResolver } from "../../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../../data/persistence/documents/records";
import { ProjectionDependencyUnavailableError } from "../../../../data/shared/dependencyUnavailable";
import type { UnwrapSecretKey } from "../../../../data/shared/unwrapSecretKeys";
import {
  buildMaterializedContainerCreatePlan,
  childContainerWriterProjectionFromCreatePlan,
} from "../../../containers";
import {
  buildMaterializedDocumentCreatePlan,
  type resolveDocumentCreateAuthor,
} from "../../../documents";
import type { PrincipalPolicyOperation } from "../../../principals/principalPolicyService";
import { readContainerWriterProjection } from "../projectionCache";
import type { ContainerWorkflowRuntime } from "../types";

export interface ContainerWithMetadataPlanInput {
  readonly author: NonNullable<ReturnType<typeof resolveDocumentCreateAuthor>>;
  readonly containerEventId: string;
  readonly containerId: string;
  readonly containerKey: Uint8Array;
  readonly containerSignedAt: string;
  readonly metadataContentKey: Uint8Array;
  readonly metadataEventId: string;
  /** The queued update holding the metadata document's whole content. */
  readonly metadataSeedUpdate?: PendingUpdateRecord | undefined;
  readonly metadataSignedAt: string;
  readonly parentProjection: ContainerWriterProjectionResponse;
  readonly parentSecretKey: UnwrapSecretKey;
  readonly policyOperation?: PrincipalPolicyOperation | undefined;
  readonly resolveProjectionUserKey: ProjectionUserKeyResolver;
  readonly runtime: ContainerWorkflowRuntime;
  readonly systemSlot?: ContainerSystemSlot | null | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
}

/** A folder's metadata document takes the folder's id, known before the create. */
export function plannedContainerMetadataDocumentId(
  containerId: string,
): string {
  return containerId;
}

async function buildPlans(input: ContainerWithMetadataPlanInput) {
  const execSql = input.runtime.infra.execSql;
  // Rebuild parent- and policy-dependent hashes, signatures, and wraps on every
  // attempt while retaining the logical mutation identities and key material.
  const containerPlan = await buildMaterializedContainerCreatePlan({
    author: input.author,
    containerId: input.containerId,
    containerKey: input.containerKey,
    execSql,
    eventId: input.containerEventId,
    metadataDocumentId: plannedContainerMetadataDocumentId(input.containerId),
    systemSlot: input.systemSlot,
    parentProjection: input.parentProjection,
    parentSecretKey: input.parentSecretKey,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    signedAt: input.containerSignedAt,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies:
      input.runtime.principalPolicies.createWarmer({
        operation: input.policyOperation,
      }),
  });
  const childProjection = childContainerWriterProjectionFromCreatePlan({
    materializedPlan: containerPlan,
    parentProjection: input.parentProjection,
  });
  const metadataDocumentPlan = await buildMaterializedDocumentCreatePlan({
    author: input.author,
    containerProjection: childProjection,
    contentKey: input.metadataContentKey,
    documentId: containerPlan.plan.metadataDocumentId,
    eventId: input.metadataEventId,
    execSql,
    knownContainerKeks: new Map([
      [containerPlan.plan.containerKeyEpochId, containerPlan.containerKey],
    ]),
    signedAt: input.metadataSignedAt,
    stillCurrent: input.stillCurrent,
    targetSecretKey: input.parentSecretKey,
    trustedLocalProjection: true,
  });
  return { containerPlan, childProjection, metadataDocumentPlan };
}

/** Refresh stale cached parent or history evidence once before submitting. */
export async function buildContainerWithMetadataPlans(
  input: ContainerWithMetadataPlanInput,
) {
  try {
    return await buildPlans(input);
  } catch (error) {
    const isStaleCachedParent =
      error instanceof ProjectionDependencyUnavailableError ||
      (error instanceof KeyingVerificationError && error.code === "rollback");
    if (!isStaleCachedParent) throw error;
  }
  if (input.stillCurrent?.() === false) return null;
  const { apiClient } = input.runtime;
  const parentId = input.parentProjection.containerId;
  apiClient.evictContainerWriterProjection(parentId);
  const parentProjection = await readContainerWriterProjection(
    apiClient,
    parentId,
    input.stillCurrent,
  );
  if (!parentProjection || input.stillCurrent?.() === false) return null;
  if (
    parentProjection.containerId !== parentId ||
    parentProjection.organizationId !== input.parentProjection.organizationId
  ) {
    throw new Error(
      "Refreshed parent projection belongs to another container or organization",
    );
  }
  return buildPlans({ ...input, parentProjection });
}
