import type { ContainerAccessManifestState } from "@tearleads/crypto";
import {
  type ContainerSystemSlot,
  isContainerSystemSlot,
} from "@tearleads/validators/containerSystemSlot";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { assertDocumentWriterProjectionConsistent } from "../../../../data/documents/shared/projection";
import type { AcknowledgedDocumentMutation } from "../../../../data/documents/shared/responses";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import type { buildMaterializedContainerCreatePlan } from "../../../containers";
import { documentWriterProjectionFromCreateResponse } from "../../../documents";
import { seedCreatedSystemChildRole } from "../../remoteHydration/destination/createdSystemChildRole";
import type { ContainerWorkflowRuntime } from "../types";

async function seedMetadataDocumentWriterProjection(input: {
  readonly runtime: ContainerWorkflowRuntime;
  readonly childProjection: ContainerWriterProjectionResponse;
  readonly metadataDocument: AcknowledgedDocumentMutation;
  readonly execSql?: ExecSql | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<void> {
  const projection = documentWriterProjectionFromCreateResponse({
    containerProjection: input.childProjection,
    response: input.metadataDocument,
  });
  try {
    await assertDocumentWriterProjectionConsistent(projection, {
      execSql: input.execSql,
      stillCurrent: input.stillCurrent,
      trustedLocalProjection: true,
    });
  } catch {
    return;
  }
  if (input.stillCurrent?.() === false) return;
  input.runtime.apiClient.primeDocumentWriterProjection(
    input.metadataDocument.id,
    projection,
  );
}

function seedChildContainerWriterProjection(input: {
  readonly childProjection: ContainerWriterProjectionResponse;
  readonly response: ContainerCreateWithMetadataDocumentResponse;
  readonly runtime: ContainerWorkflowRuntime;
}): void {
  const createdManifestHash =
    input.response.container.manifestHead.manifestHash;
  const projectedManifestHash = input.childProjection.path.at(-1)?.manifestHash;
  if (
    !createdManifestHash ||
    !projectedManifestHash ||
    input.childProjection.containerId !==
      input.response.container.containerId ||
    projectedManifestHash !== createdManifestHash
  ) {
    return;
  }
  input.runtime.apiClient.primeContainerWriterProjection(
    input.response.container.containerId,
    input.childProjection,
  );
}

/**
 * The persisted slot is the one this client signed into the manifest state.
 * The acknowledgement already refused a response that echoed anything else,
 * so the server's column never chooses which local record becomes Trash.
 */
function signedCreateSystemSlot(
  state: ContainerAccessManifestState,
): ContainerSystemSlot | null {
  if (state.systemSlot === null) return null;
  if (!isContainerSystemSlot(state.systemSlot)) {
    throw new Error("Container create plan signed an invalid system slot");
  }
  return state.systemSlot;
}

/**
 * Primes locally-built writer projections and persists verified creator roles
 * for newly acknowledged system children so cold restarts keep offline access
 * without forcing an unwatermarked child-lane re-listing.
 */
export async function seedChildContainerWithMetadata(input: {
  readonly childProjection: ContainerWriterProjectionResponse;
  readonly containerPlan: Awaited<
    ReturnType<typeof buildMaterializedContainerCreatePlan>
  >;
  readonly execSql: ExecSql;
  readonly metadataDocument: AcknowledgedDocumentMutation;
  readonly metadataDocumentId: string;
  readonly parentId: string;
  readonly response: ContainerCreateWithMetadataDocumentResponse;
  readonly runtime: ContainerWorkflowRuntime;
  readonly stillCurrent?: (() => boolean) | undefined;
}) {
  await seedMetadataDocumentWriterProjection({
    childProjection: input.childProjection,
    execSql: input.execSql,
    metadataDocument: input.metadataDocument,
    runtime: input.runtime,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  seedChildContainerWriterProjection({
    childProjection: input.childProjection,
    response: input.response,
    runtime: input.runtime,
  });
  const { plan } = input.containerPlan;
  const systemSlot = signedCreateSystemSlot(plan.state);
  const created = input.response.container;
  await seedCreatedSystemChildRole({
    child: {
      acknowledgedManifestHash: created.manifestHead.manifestHash,
      containerId: created.containerId,
      epoch: plan.state.epoch,
      manifestHash: plan.manifestHash,
      metadataDocumentId: input.metadataDocumentId,
      organizationId: created.organizationId,
      parentContainerId: input.parentId,
      signerUserId: plan.event.signerUserId,
      systemSlot,
    },
    execSql: input.execSql,
    isCurrent: input.stillCurrent,
    log: input.runtime.util.log,
    logError: input.runtime.util.logError,
  });
  if (input.stillCurrent?.() === false) return null;
  return {
    accessManifestHash: created.manifestHead.manifestHash,
    containerId: created.containerId,
    createdAt: created.createdAt,
    metadataDocumentId: input.metadataDocumentId,
    organizationId: created.organizationId,
    parentId: input.parentId,
    systemSlot,
    updatedAt: created.updatedAt,
  };
}
