import type {
  PrincipalPolicyAuthorization,
  VerifiedAccessEvent,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { verifyContainerAccessManifest } from "@tearleads/crypto";
import type {
  ContainerManifestRef,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { getCurrentAccessManifestHead } from "../../../../access/read/accessManifestStore";
import { isCanonicalLowercaseUuid } from "../../../../utils/postgresSql";
import { loadLiveContainerOrganizations } from "../../liveContainerRows";
import {
  ContainerMutationError,
  containerManifestAlreadyExists,
  containerUnavailable,
  mutationStateStale,
} from "../errors";
import type { ContainerMutationContext } from "../types";
import { prefetchMutationPath } from "./prefetchPath";
import {
  assertDistinctManifestRefs,
  resolveVerifiedStoredContainerManifest,
} from "./storedManifestArtifacts";

interface VerifyContainerManifestFromRequestArtifacts {
  readonly destinationParentContainerPath?:
    | readonly VerifiedContainerAccessManifest[]
    | undefined;
  readonly parentContainerPath?:
    | readonly VerifiedContainerAccessManifest[]
    | undefined;
  readonly previousContainerPath?:
    | readonly VerifiedContainerAccessManifest[]
    | undefined;
  readonly previousManifest: VerifiedContainerAccessManifest | null;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}

async function getCachedCurrentAccessManifestHead(
  context: ContainerMutationContext,
  containerId: string,
) {
  if (context.manifestHeadByContainerId.has(containerId)) {
    return context.manifestHeadByContainerId.get(containerId) ?? null;
  }

  const head = await getCurrentAccessManifestHead(
    "container",
    containerId,
    context.executor,
  );
  context.manifestHeadByContainerId.set(containerId, head);
  return head;
}

export async function assertManifestHeadCurrent(
  context: ContainerMutationContext,
  manifest: VerifiedContainerAccessManifest,
  label: string,
): Promise<void> {
  const head = await getCachedCurrentAccessManifestHead(
    context,
    manifest.state.containerId,
  );

  if (!head) {
    throw new ContainerMutationError(`${label} manifest head missing`, 404);
  }

  if (head.manifestHash !== manifest.manifestHash) {
    throw mutationStateStale(`${label} manifest head is stale`);
  }
}

/**
 * The path must start at a root and each element must be the child of the
 * one before it, by container id. A manifest pins the parent manifest it was
 * created or moved under, and that pin lags once the parent's head advances;
 * requiring the pin to equal the parent's current head here would refuse
 * every mutation on a descendant after any ancestor change. The heads a
 * mutation is authorized against are the current ones
 * (assertCurrentContainerPath checks each element is a head), and the event
 * signs them as its dependencies, so the pin stays a creation-time fact and
 * is not a condition here. The root anchor is: the event cites exactly this
 * path, and stored re-verification rebuilds the path from those citations,
 * so a path missing its top would commit a head that can never be verified.
 */
export function assertContainerPathEdges(
  path: readonly VerifiedContainerAccessManifest[],
  label: string,
): void {
  if (path[0] && path[0].state.parentContainerId !== null) {
    throw new ContainerMutationError(
      `${label} does not start at a root container`,
      409,
    );
  }

  for (let index = 1; index < path.length; index += 1) {
    const parent = path[index - 1];
    const child = path[index];

    if (!parent || !child) {
      continue;
    }

    if (child.state.parentContainerId !== parent.state.containerId) {
      throw new ContainerMutationError(
        `${label} does not match container parent edges`,
        409,
      );
    }
  }
}

export async function assertCurrentContainerPath(
  context: ContainerMutationContext,
  refs: readonly ContainerManifestRef[] | undefined,
  label: string,
): Promise<VerifiedContainerAccessManifest[] | undefined> {
  if (refs === undefined) {
    return;
  }
  assertDistinctManifestRefs(refs, label);
  await prefetchMutationPath(context, refs);

  const path: VerifiedContainerAccessManifest[] = [];
  for (const [index, ref] of refs.entries()) {
    const manifest = await resolveVerifiedStoredContainerManifest(
      context,
      ref,
      `${label}[${index}]`,
    );
    await assertManifestHeadCurrent(context, manifest, `${label}[${index}]`);
    path.push(manifest);
  }

  const unverifiedContainerIds = path
    .map((manifest) => manifest.state.containerId)
    .filter((id) => !context.verifiedLiveContainerOrgs?.has(id));
  const liveOrganizations =
    unverifiedContainerIds.length === 0
      ? new Map<string, string>()
      : await loadLiveContainerOrganizations(
          context.executor,
          unverifiedContainerIds,
        );
  for (const [id, organizationId] of liveOrganizations) {
    context.verifiedLiveContainerOrgs?.set(id, organizationId);
  }
  for (const [index, manifest] of path.entries()) {
    const liveOrganizationId =
      context.verifiedLiveContainerOrgs?.get(manifest.state.containerId) ??
      liveOrganizations.get(manifest.state.containerId);
    if (liveOrganizationId !== manifest.state.organizationId) {
      throw containerUnavailable(`${label}[${index}]`);
    }
  }
  assertContainerPathEdges(path, label);
  return path;
}

export async function assertMutationHeadCanAdvance(
  context: ContainerMutationContext,
  manifest: VerifiedContainerAccessManifest,
): Promise<void> {
  const currentHead = await getCachedCurrentAccessManifestHead(
    context,
    manifest.state.containerId,
  );

  if (manifest.event.event.eventType === "container.create") {
    if (currentHead) {
      throw containerManifestAlreadyExists();
    }
    return;
  }

  if (!currentHead) {
    throw new ContainerMutationError("Container manifest head missing", 404);
  }

  if (currentHead.manifestHash !== manifest.state.previousManifestHash) {
    throw mutationStateStale("Container manifest head is stale");
  }
}

/**
 * Derives the manifest a mutation commits from its signed event and the
 * stored heads it cites, and requires it to hash to the request's
 * `expectedManifestHash`: the request carries the hash, not the manifest.
 */
export async function verifyContainerManifestFromRequest(
  request: Pick<ContainerMutationRequest, "expectedManifestHash">,
  event: VerifiedAccessEvent,
  artifacts: VerifyContainerManifestFromRequestArtifacts,
): Promise<VerifiedContainerAccessManifest> {
  const result = await verifyContainerAccessManifest({
    event,
    expectedManifestHash: request.expectedManifestHash,
    previousManifest: artifacts.previousManifest,
    principalPolicies: artifacts.principalPolicies,
    ...(artifacts.destinationParentContainerPath !== undefined
      ? {
          destinationParentContainerPath:
            artifacts.destinationParentContainerPath,
        }
      : {}),
    ...(artifacts.parentContainerPath !== undefined
      ? { parentContainerPath: artifacts.parentContainerPath }
      : {}),
    ...(artifacts.previousContainerPath !== undefined
      ? { previousContainerPath: artifacts.previousContainerPath }
      : {}),
  });

  if (!result.ok) {
    throw result.error;
  }

  if (result.value.event.event.eventType === "container.create") {
    if (!isCanonicalLowercaseUuid(result.value.state.containerId)) {
      throw new ContainerMutationError(
        "Container id must be a canonical lowercase UUID",
        400,
      );
    }
    if (!isCanonicalLowercaseUuid(result.value.state.metadataDocumentId)) {
      throw new ContainerMutationError(
        "Container metadataDocumentId must be a canonical lowercase UUID",
        400,
      );
    }
  }

  return result.value;
}
