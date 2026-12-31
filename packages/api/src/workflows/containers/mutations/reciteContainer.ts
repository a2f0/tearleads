import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerReciteRequest } from "@tearleads/validators/request";
import type { ContainerReciteResponse } from "@tearleads/validators/response";
import { servedAccessManifestBundleDigest } from "../../../access/read/accessManifestBundleDigest";
import { storeVerifiedAccessManifestInTransaction } from "../../../access/write/accessManifestStore";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import {
  appendOrganizationReadModelChangeInTransaction,
  lockOrganizationReadModelHeadForUpdateInTransaction,
} from "../../organizations/readModel/readModelChanges";
import { enqueueContainerManifestTransparencyLeaf } from "../../transparency/activeLog";
import { createContainerWriterProjectionContext } from "../writerProjection";
import { markStoredContainerManifest } from "../writerProjection/markStoredManifest";
import {
  mutationStateStale,
  runConflictBoundary,
  toMutationError,
} from "./errors";
import { persistContainerStructure } from "./shared/containerStructure";
import {
  assertAccessEventDependenciesMatchRequest,
  verifyMutationEvent,
} from "./shared/events";
import { assertVerifiedContainerGrantReferencesValid } from "./shared/groupReferences";
import {
  assertCurrentContainerPath,
  assertManifestHeadCurrent,
  assertMutationHeadCanAdvance,
  verifyContainerManifestFromRequest,
} from "./shared/manifests";
import { assertPrincipalPoliciesCurrent } from "./shared/principalPolicies";
import { resolveVerifiedStoredContainerManifest } from "./shared/storedManifestArtifacts";
import type { ContainerMutationContext } from "./types";

export interface ReciteContainerInput {
  readonly expectedContainerId: string;
  readonly fingerprint: string;
  readonly request: ContainerReciteRequest;
  readonly userId: string;
}

export interface ReciteContainerOutcome {
  readonly ancestorIds: readonly string[];
  readonly response: ContainerReciteResponse;
}

async function verifyRecitation(
  context: ContainerMutationContext,
  input: ReciteContainerInput,
): Promise<{
  readonly ancestorIds: readonly string[];
  readonly manifest: VerifiedContainerAccessManifest;
}> {
  const previousContainerPath = await assertCurrentContainerPath(
    context,
    input.request.previousContainerPathRefs,
    "previousContainerPathRefs",
  );
  const previousManifest = await resolveVerifiedStoredContainerManifest(
    context,
    input.request.previousManifestRef,
    "previousManifestRef",
  );
  await assertManifestHeadCurrent(
    context,
    previousManifest,
    "previousManifestRef",
  );
  const principalPolicies = await assertPrincipalPoliciesCurrent(
    context.executor,
    input.request.principalPolicyRefs,
    {
      referencedPrincipalHeads: (previousContainerPath ?? []).flatMap(
        (manifest) => manifest.state.referencedPrincipalHeads,
      ),
      requesterUserId: input.userId,
    },
  );
  const event = await verifyMutationEvent(context.executor, {
    ...input,
    expectedEventType: "container.recite",
  });
  assertAccessEventDependenciesMatchRequest(input.request, event);
  const manifest = await verifyContainerManifestFromRequest(
    input.request,
    event,
    {
      previousContainerPath,
      previousManifest,
      principalPolicies,
    },
  );
  return {
    ancestorIds: (previousContainerPath ?? [])
      .slice(0, -1)
      .map((entry) => entry.state.containerId),
    manifest,
  };
}

async function persistRecitation(
  context: ContainerMutationContext,
  manifest: VerifiedContainerAccessManifest,
  userId: string,
): Promise<ContainerReciteResponse> {
  const container = await persistContainerStructure(
    context.executor,
    manifest,
    new Date(),
    userId,
  );
  const manifestHead = await runConflictBoundary(() =>
    storeVerifiedAccessManifestInTransaction(
      { verifiedManifest: manifest },
      context.executor,
    ),
  );
  if (manifestHead.manifestHash !== manifest.manifestHash)
    throw mutationStateStale("Container manifest head is stale");
  await enqueueContainerManifestTransparencyLeaf(context.executor, manifest);
  await markStoredContainerManifest(context.executor, manifest.manifestHash);
  // No KEK, wrap, grant, parent edge, or tombstone changes accompany a re-cite:
  // the new manifest keeps the previous direct grants. The grants listing
  // (organizations/containerGrants.ts) shows this container's new manifest
  // head only when it grants directly, so only then is the lane stamped.
  // Each request commits independently; a client can stop before its next
  // descendant. A later request therefore cannot own this durable cursor.
  if (manifest.state.directGrants.length > 0) {
    await appendOrganizationReadModelChangeInTransaction(context.executor, {
      organizationId: manifest.state.organizationId,
      lanes: ["grants"],
    });
  }
  return {
    ...(isContainerSystemSlot(container.systemSlot)
      ? { systemSlot: container.systemSlot }
      : {}),
    bundleDigest: await servedAccessManifestBundleDigest(manifest),
    containerId: manifest.state.containerId,
    organizationId: manifest.state.organizationId,
    parentId: manifest.state.parentContainerId,
    createdAt: container.createdAt.toISOString(),
    updatedAt: container.updatedAt.toISOString(),
    eventHash: manifest.event.eventHash,
    manifestHead: {
      epoch: manifestHead.epoch,
      manifestHash: manifestHead.manifestHash,
      previousManifestHash: manifest.state.previousManifestHash,
    },
  };
}

export async function runReciteContainerWorkflow(
  db: ApiDatabase,
  input: ReciteContainerInput,
): Promise<ReciteContainerOutcome> {
  try {
    return await db.transaction(async (executor) => {
      const context: ContainerMutationContext = {
        executor,
        manifestHeadByContainerId: new Map(),
        verifiedManifestByHash: new Map(),
        writerProjectionContext:
          createContainerWriterProjectionContext(executor),
      };
      const { manifest: initial } = await verifyRecitation(context, input);
      await assertVerifiedContainerGrantReferencesValid({
        executor,
        manifest: initial,
      });
      if (
        !(await lockOrganizationReadModelHeadForUpdateInTransaction(
          executor,
          initial.state.organizationId,
        ))
      ) {
        throw new Error("Organization read-model cursor head is missing");
      }
      // Match other container mutations: verify mutable heads and authority
      // again after assertVerifiedContainerGrantReferencesValid acquired the
      // group locks and the organization-head lock above completed the scope.
      context.manifestHeadByContainerId.clear();
      const { ancestorIds, manifest } = await verifyRecitation(context, input);
      if (manifest.state.organizationId !== initial.state.organizationId)
        throw mutationStateStale("Container organization changed");
      await assertVerifiedContainerGrantReferencesValid({ executor, manifest });
      await assertMutationHeadCanAdvance(context, manifest);
      await assertOrganizationCanSync(
        executor,
        manifest.state.organizationId,
        input.userId,
      );
      return {
        ancestorIds,
        response: await persistRecitation(context, manifest, input.userId),
      };
    });
  } catch (error) {
    throw toMutationError(error) ?? error;
  }
}
