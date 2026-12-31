import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  KeyingVerificationError,
  normalizeContainerDeleteAccessEventBody,
  type VerifiedAccessEvent,
} from "@tearleads/crypto";
import type { ContainerDeletionProof } from "@tearleads/validators/response";
import { getStoredAccessEventByObjectType } from "../../access/read/accessManifestStore";
import { OrganizationTwoFactorRequiredError } from "../../utils/requestTwoFactorStanding";
import { DocumentWriterProjectionError } from "../documents/writerProjectionError";
import {
  type LoadedProjectionManifestBundle,
  loadProjectionManifestBundleByHash,
} from "../documents/writerProjectionManifestDependencies";
import { loadDocumentPurgeAuthorizationMaterial } from "../documents/writerProjectionPurgeProof";
import {
  requireDirectOrganizationAccess,
  requireOrganizationAccessCandidate,
} from "../organizations/access";
import { OrganizationManagerError } from "../organizations/errors";
import { projectionPolicyReferences } from "../principals/projection/projectionPolicyReferences";
import { PrincipalPolicyError } from "../principals/shared";
import { ContainerWriterProjectionError } from "./writerProjection";

/** False as well without the second factor that the organization requires. */
async function isOrganizationAdmin(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<boolean> {
  try {
    const admin = { ...input, requireAdmin: true };
    // The full check reads signed histories, which may be long or damaged. Only
    // somebody listed as an admin may cause that, or see how it ends.
    await requireOrganizationAccessCandidate(admin);
    await requireDirectOrganizationAccess(admin);
    return true;
  } catch (error) {
    if (
      error instanceof OrganizationTwoFactorRequiredError ||
      (error instanceof OrganizationManagerError &&
        (error.status === 403 || error.status === 404))
    ) {
      return false;
    }
    throw error;
  }
}

/** Damaged evidence costs only the folder it belongs to its answer. */
function toProjectionError(error: unknown): unknown {
  const damaged =
    error instanceof KeyingVerificationError ||
    ((error instanceof DocumentWriterProjectionError ||
      error instanceof OrganizationManagerError ||
      error instanceof PrincipalPolicyError) &&
      error.status === 409);
  return damaged
    ? new ContainerWriterProjectionError(error.message, 409)
    : error;
}

async function proofForAdmin(input: {
  readonly executor: DatabaseSession;
  readonly stored: VerifiedAccessEvent;
  readonly userId: string;
}): Promise<ContainerDeletionProof | null> {
  const { executor, stored, userId } = input;
  const { organizationId } = stored.event;
  if (!(await isOrganizationAdmin({ executor, organizationId, userId }))) {
    return null;
  }
  const { authorizingContainerManifestHashes } =
    normalizeContainerDeleteAccessEventBody(stored.body);
  const leafManifestHash = authorizingContainerManifestHashes.at(-1);
  if (!leafManifestHash) return null;
  const manifestCache = new Map<string, LoadedProjectionManifestBundle>();
  const leaf = await loadProjectionManifestBundleByHash(
    executor,
    leafManifestHash,
    manifestCache,
  );
  if (leaf.objectKind !== "container") {
    throw new DocumentWriterProjectionError(
      "Container deletion authorization path has the wrong object kind",
      409,
    );
  }
  const namesGroup = projectionPolicyReferences(
    [leaf.bundle],
    organizationId,
  ).some(({ principalType }) => principalType === "group");
  if (!namesGroup) return null;
  const { authorizingContainerManifestHistory, authorizingContainerPath } =
    await loadDocumentPurgeAuthorizationMaterial({
      authorizingContainerManifestHashes,
      executor,
      manifestCache,
    });
  // The policy evidence of the whole batch is read from all of these. A damaged
  // one has to fail here, before it is among them.
  projectionPolicyReferences(
    [...authorizingContainerPath, ...authorizingContainerManifestHistory],
    organizationId,
  );
  return {
    body: stored.body,
    containerManifestHistory: authorizingContainerManifestHistory,
    event: { ...stored.event },
    organizationId,
    path: authorizingContainerPath,
  };
}

/**
 * The proof that a container was deleted, for a current admin of its
 * organization, if its last state names a group: only then does somebody have
 * to change that group, and only an admin can. Everybody else gets null, so
 * that the plain answer does not tell them that a proof exists.
 */
export async function loadContainerDeletionProof(input: {
  readonly containerId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<ContainerDeletionProof | null> {
  const { containerId, executor, userId } = input;
  const stored = await getStoredAccessEventByObjectType({
    eventType: "container.delete",
    executor,
    objectId: containerId,
    objectKind: "container",
  });
  if (!stored) return null;
  try {
    return await proofForAdmin({ executor, stored, userId });
  } catch (error) {
    throw toProjectionError(error);
  }
}
