import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  cachedDestinationRole,
  cachedDurableSessionRole,
  captureSessionRoleResetEpoch,
  type DestinationRole,
  persistVerifiedSessionRole,
  rememberDestinationRole,
} from "./destinationRoleCache";

/**
 * Records the verified destination role of a direct root system child this
 * session just signed and had acknowledged on create, when its parent root is
 * already verified as belonging to the same user. Persists into
 * `verified_session_roots` best-effort so cold restarts retain offline access
 * without forcing an extra child-lane verification pass.
 */
export async function seedCreatedSystemChildRole(input: {
  readonly child: {
    readonly acknowledgedManifestHash?: string | undefined;
    readonly containerId: string;
    readonly epoch?: number | undefined;
    readonly manifestHash?: string | undefined;
    readonly metadataDocumentId: string;
    readonly organizationId: string;
    readonly parentContainerId: string;
    readonly signerUserId: string;
    readonly systemSlot: string | null;
  };
  readonly execSql: ExecSql;
  readonly isCurrent?: (() => boolean) | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly logError?: ((message: string, error: unknown) => void) | undefined;
}): Promise<void> {
  const { child, execSql, isCurrent } = input;
  if (
    child.systemSlot === null ||
    (child.epoch !== undefined && child.epoch !== 1) ||
    (child.manifestHash !== undefined &&
      child.acknowledgedManifestHash !== child.manifestHash)
  ) {
    return;
  }
  const resetEpoch = captureSessionRoleResetEpoch(
    execSql,
    child.organizationId,
  );
  const parentIdentity = {
    id: child.parentContainerId,
    organizationId: child.organizationId,
  };
  const liveParentRole = cachedDestinationRole(execSql, parentIdentity);
  const durableParentRole = cachedDurableSessionRole(execSql, parentIdentity);
  const parentRole = liveParentRole ?? durableParentRole;
  if (
    !parentRole ||
    parentRole.parentId !== null ||
    parentRole.systemSlot !== null ||
    parentRole.rootContainerId !== child.parentContainerId ||
    parentRole.createSignerUserId !== child.signerUserId
  ) {
    return;
  }
  const childIdentity = {
    id: child.containerId,
    organizationId: child.organizationId,
  };
  const role: DestinationRole = {
    createSignerUserId: child.signerUserId,
    metadataDocumentId: child.metadataDocumentId,
    parentId: child.parentContainerId,
    rootContainerId: child.parentContainerId,
    rootCreateManifestHash: liveParentRole?.rootCreateManifestHash ?? "",
    rootCreateSignerUserId: parentRole.createSignerUserId,
    rootMetadataDocumentId: liveParentRole?.rootMetadataDocumentId ?? "",
    systemSlot: child.systemSlot,
  };
  if (liveParentRole) {
    rememberDestinationRole(execSql, childIdentity, role);
  }
  if (isCurrent?.() === false) return;
  try {
    await persistVerifiedSessionRole(execSql, childIdentity, role, resetEpoch);
  } catch (error) {
    const message =
      "Container contents: failed to persist created system child role";
    if (input.logError) {
      input.logError(message, error);
    } else {
      input.log?.(message);
    }
  }
}
