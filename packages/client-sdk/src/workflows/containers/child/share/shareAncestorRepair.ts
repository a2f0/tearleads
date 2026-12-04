import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { ContainerAuthorAccessError } from "../../../../data/containers/shared/authorAccess";
import type {
  ContainerMutationAuthor,
  ContainerRekeyApi,
  ContainerShareApi,
} from "../../../../data/containers/shared/types";
import {
  ContainerKekRepairInaccessibleError,
  ContainerKekTargetUnreachableError,
} from "../../../../data/documents/shared/containerKek";
import type {
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../../../../data/keyingProjectionVerification";
import type { SecurityIncidentReporter } from "../../../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import { rekeyRemoteContainer } from "../rekey/rekeyRemote";

function carriesDirectGrant(
  projection: ContainerWriterProjectionResponse,
): boolean {
  const directGrants = Reflect.get(
    Object(projection.path.at(-1)?.state),
    "directGrants",
  );
  return Array.isArray(directGrants) && directGrants.length > 0;
}

/** The first level on the path, the container included, pinning a retired epoch. */
function firstStaleLevelId(
  projection: ContainerWriterProjectionResponse,
): string | null {
  const keks = projection.containerKeks;
  for (let index = 1; index < keks.length; index += 1) {
    const kek = keks[index];
    if (
      kek &&
      kek.parentContainerKeyEpochId !== keks[index - 1]?.containerKeyEpochId
    ) {
      return kek.containerId;
    }
  }
  return null;
}

/**
 * Repair a stale path down to and including a container before granting on it
 * (#2340).
 *
 * A chain with no grant beneath it may sit lazily stale after an ancestor
 * rotation, since nobody's writes depend on it. The first grant changes that:
 * its grantee could never re-key the levels above its container, so the server
 * refuses a first grant below a stale chain. The container's own edge must be
 * current too, because a grant cites the parent's current epoch and the
 * container's key epoch has to pin it. The sharer administers the container
 * through a grant at or above it, and the levels above that grant are already
 * current, so every stale level here is one the sharer can re-key. These
 * repairs are standalone and need not be atomic with the grant: a repair never
 * strands anyone.
 *
 * Every share does this, not only a first grant, which is all the server
 * insists on. Because the structural carry-node cap ensures rotations carry
 * every owed ancestor, an already-granted container is stale only after an
 * anomalous or dishonest server state; the sharer repairs any reachable level
 * while it is already here.
 */
function boundRekeyResult(
  apiClient: Partial<Pick<ContainerRekeyApi, "rekeyContainerResult">>,
) {
  const { rekeyContainerResult } = apiClient;
  return rekeyContainerResult
    ? { rekeyContainerResult: rekeyContainerResult.bind(apiClient) }
    : {};
}

// Defensive fallback: if an anomalous or dishonest server ever left a level
// above an already-granted container stale where this sharer cannot re-key it,
// let the server decide rather than blocking a grant it would accept.
function serverDecidesStaleLevel(
  staleLevelId: string,
  containerId: string,
  projection: ContainerWriterProjectionResponse,
): boolean {
  return staleLevelId !== containerId && carriesDirectGrant(projection);
}

export async function projectionWithCurrentAncestors(input: {
  apiClient: ContainerShareApi &
    Partial<Pick<ContainerRekeyApi, "rekeyContainer" | "rekeyContainerResult">>;
  author: ContainerMutationAuthor;
  containerId: string;
  execSql: ExecSql;
  previousProjection: ContainerWriterProjectionResponse;
  reportSecurityIncident: SecurityIncidentReporter;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  stillCurrent?: (() => boolean) | undefined;
  targetSecretKey: UnwrapSecretKey;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}): Promise<ContainerWriterProjectionResponse | null> {
  const { rekeyContainer } = input.apiClient;
  let projection = input.previousProjection;
  // Each round repairs one level, and a path has a bounded number of them.
  for (let round = 0; round < projection.containerKeks.length; round += 1) {
    const staleLevelId = firstStaleLevelId(projection);
    if (staleLevelId === null) return projection;
    if (!rekeyContainer) {
      // Not a repair someone else owes: the adapter simply cannot make one.
      throw new Error(
        "Container share must re-key a stale path, which needs rekeyContainer",
      );
    }
    const serverDecides = serverDecidesStaleLevel(
      staleLevelId,
      input.containerId,
      projection,
    );
    const repaired = await rekeyRemoteContainer(
      {
        api: {
          getContainerWriterProjection: (containerId, options) =>
            input.apiClient.getContainerWriterProjection(containerId, options),
          reciteContainer: (...args) =>
            input.apiClient.reciteContainer(...args),
          rekeyContainer: rekeyContainer.bind(input.apiClient),
          ...boundRekeyResult(input.apiClient),
        },
        encapsulationSecretKey: input.targetSecretKey,
        execSql: input.execSql,
        reportSecurityIncident: input.reportSecurityIncident,
      },
      {
        author: input.author,
        containerId: staleLevelId,
        resolveProjectionUserKey: input.resolveProjectionUserKey,
        stillCurrent: input.stillCurrent,
        warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      },
    ).catch((error: unknown) => {
      const outOfReach =
        error instanceof ContainerAuthorAccessError ||
        error instanceof ContainerKekTargetUnreachableError;
      if (outOfReach && serverDecides) return null;
      throw outOfReach
        ? new ContainerKekRepairInaccessibleError(staleLevelId)
        : error;
    });
    if (input.stillCurrent?.() === false) return null;
    if (!repaired) return serverDecides ? projection : null;
    const refreshed = await input.apiClient.getContainerWriterProjection(
      input.containerId,
      { stillCurrent: input.stillCurrent },
    );
    if (!refreshed) return null;
    projection = refreshed;
  }
  return firstStaleLevelId(projection) === null ? projection : null;
}
