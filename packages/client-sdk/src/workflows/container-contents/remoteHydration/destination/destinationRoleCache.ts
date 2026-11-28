import { KeyingVerificationError } from "@tearleads/crypto";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import type { RemoteContainer } from "../types";

export interface DestinationRole
  extends Pick<RemoteContainer, "metadataDocumentId" | "systemSlot"> {
  /** Fixed parent only for roots/system slots; ordinary parent edges can move. */
  readonly parentId?: string | null;
  /** Signer of the epoch-1 `container.create`; immutable through successors. */
  readonly createSignerUserId: string;
  readonly rootContainerId: string;
  readonly rootCreateManifestHash: string;
  /** Signer of the root ancestor's epoch-1 `container.create`. */
  readonly rootCreateSignerUserId: string;
  readonly rootMetadataDocumentId: string;
}
/** Roles are verified and cached under the container's id and organization. */
type DestinationIdentity = Pick<RemoteContainer, "id" | "organizationId">;
interface DestinationRoles {
  fixed: Map<string, DestinationRole>;
  ordinary: Map<string, DestinationRole>;
}
const rolesByDatabase = new WeakMap<ExecSql, DestinationRoles>();
const MAX_ROLES = 1_000;

function destinationKey(identity: DestinationIdentity): string {
  return JSON.stringify([identity.organizationId, identity.id]);
}

export function cachedDestinationRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
): DestinationRole | undefined {
  const roles = rolesByDatabase.get(execSql);
  const key = destinationKey(listed);
  return roles?.fixed.get(key) ?? roles?.ordinary.get(key);
}

export function rememberDestinationRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
  role: DestinationRole,
): void {
  // Shared verification forbids moves of roots and system containers, and all
  // successors preserve the signed slot, metadata id and creator. Cache only
  // these immutable fields; authority, key material and ordinary parent edges
  // remain outside this cache. Reuse does not authorize any read or write
  // operation, so logout and identity switches do not need to invalidate these
  // roles: the session-root creator check runs on every reuse.
  if (
    role.parentId !== undefined &&
    role.parentId !== null &&
    role.systemSlot === null
  ) {
    throw new Error(
      "Ordinary container parents cannot enter the immutable binding cache",
    );
  }
  let cache = rolesByDatabase.get(execSql);
  if (!cache) {
    cache = { fixed: new Map(), ordinary: new Map() };
    rolesByDatabase.set(execSql, cache);
  }
  // Ordinary directory growth must not evict root/system reconciliation roles.
  // Both buckets are bounded independently.
  const roles = role.parentId === undefined ? cache.ordinary : cache.fixed;
  const key = destinationKey(listed);
  if (roles.size >= MAX_ROLES && !roles.has(key)) {
    const oldest = roles.keys().next().value;
    if (oldest !== undefined) roles.delete(oldest);
  }
  roles.set(key, role);
}

/**
 * Throws a typed `KeyingVerificationError` when a verified destination role is
 * not a root whose epoch-1 `container.create` was signed by `sessionUserId`.
 */
export function assertVerifiedSessionRootRole(
  role: DestinationRole,
  sessionUserId: string | null | undefined,
): void {
  if (role.parentId !== null) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "session root reconciliation target is not a verified root",
    );
  }
  if (role.systemSlot !== null) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "acknowledged session root cannot be a system container",
    );
  }
  if (!sessionUserId || role.createSignerUserId !== sessionUserId) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "acknowledged session root was not created by the session user",
    );
  }
}

/**
 * Whether a verified destination role belongs to a personal root whose epoch-1
 * `container.create` was signed by `sessionUserId`.
 */
export function isVerifiedSessionRootRole(
  role: DestinationRole,
  sessionUserId: string | null | undefined,
): boolean {
  try {
    assertVerifiedSessionRootRole(role, sessionUserId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a remotely hydrated container has a cached verified destination role
 * proving it is a root whose epoch-1 `container.create` was signed by `userId`.
 */
export function isVerifiedSessionRootContainer(
  execSql: ExecSql | undefined,
  container: DestinationIdentity,
  userId: string | null | undefined,
): boolean {
  if (!execSql) return false;
  const role = cachedDestinationRole(execSql, container);
  return role !== undefined && isVerifiedSessionRootRole(role, userId);
}

/**
 * Whether a remotely hydrated system container has a cached verified role
 * proving both it and its ancestor root were created by `userId` under
 * `expectedRootId` for `expectedSlot`.
 */
export function isVerifiedSessionSystemContainer(
  execSql: ExecSql | undefined,
  container: DestinationIdentity,
  input: {
    readonly expectedRootId: string | null | undefined;
    readonly expectedSlot: string;
    readonly userId: string | null | undefined;
  },
): boolean {
  if (!execSql || !input.userId || !input.expectedRootId) return false;
  const role = cachedDestinationRole(execSql, container);
  if (!role) return false;
  return (
    role.systemSlot === input.expectedSlot &&
    role.rootContainerId === input.expectedRootId &&
    role.parentId === input.expectedRootId &&
    role.createSignerUserId === input.userId &&
    role.rootCreateSignerUserId === input.userId
  );
}
