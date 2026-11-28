import { KeyingVerificationError } from "@tearleads/crypto";
import {
  loadVerifiedSessionRoles,
  type StoredVerifiedSessionRole,
  saveVerifiedSessionRole,
} from "../../../../data/persistence/container-contents/verifiedSessionRootPersistence";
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

/**
 * Offline-only verified creator record hydrated from durable
 * `verified_session_roots`. Consulted solely by local root/system destination
 * lookups (`findRootContainerState` / `findSystemContainerStateForRoot`);
 * `resolveDestinationRole` never reads it, so online hydration always runs
 * full topology, authority, and lineage checks after a restart.
 */
interface OfflineSessionRole {
  readonly createSignerUserId: string;
  readonly parentId: string | null;
  readonly rootContainerId: string;
  readonly rootCreateSignerUserId: string;
  readonly systemSlot: string | null;
}

/** Roles are verified and cached under the container's id and organization. */
type DestinationIdentity = Pick<RemoteContainer, "id" | "organizationId">;
interface DestinationRoles {
  fixed: Map<string, DestinationRole>;
  ordinary: Map<string, DestinationRole>;
}
const rolesByDatabase = new WeakMap<ExecSql, DestinationRoles>();
const offlineSessionRolesByDatabase = new WeakMap<
  ExecSql,
  Map<string, OfflineSessionRole>
>();
const hydratedOfflineSessionDatabases = new WeakSet<ExecSql>();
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

function cachedOfflineSessionRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
): OfflineSessionRole | undefined {
  return offlineSessionRolesByDatabase
    .get(execSql)
    ?.get(destinationKey(listed));
}

function isEligibleDurableSessionRole(
  listed: DestinationIdentity,
  role: DestinationRole,
): StoredVerifiedSessionRole | null {
  if (!listed.organizationId || !listed.id || role.parentId === undefined) {
    return null;
  }
  const systemSlot = role.systemSlot ?? null;
  const isPersonalRoot = role.parentId === null && systemSlot === null;
  const isRootSystemChild =
    role.parentId !== null &&
    role.parentId === role.rootContainerId &&
    systemSlot !== null;
  if (!isPersonalRoot && !isRootSystemChild) return null;
  return {
    containerId: listed.id,
    createSignerUserId: role.createSignerUserId,
    organizationId: listed.organizationId,
    parentId: role.parentId,
    rootContainerId: role.rootContainerId,
    rootCreateSignerUserId: role.rootCreateSignerUserId,
    systemSlot,
  };
}

export function rememberDestinationRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
  role: DestinationRole,
): void {
  // Shared verification forbids moves of roots and system containers, and all
  // successors preserve the signed slot, metadata id and creator. Cache only
  // these immutable fields; authority, key material and ordinary parent edges
  // remain outside this cache. These roles gate session-root selection,
  // stale-root recovery, and pre-login system-container reconciliation, so the
  // session-root creator check runs on every reuse even across user switches.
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
 * Durably records a verified non-metadata root or direct root system child
 * into `verified_session_roots` and the offline-only lookup cache.
 */
export async function persistVerifiedSessionRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
  role: DestinationRole,
): Promise<void> {
  const durable = isEligibleDurableSessionRole(listed, role);
  if (!durable) return;
  await saveVerifiedSessionRole(execSql, durable);
  let offlineCache = offlineSessionRolesByDatabase.get(execSql);
  if (!offlineCache) {
    offlineCache = new Map();
    offlineSessionRolesByDatabase.set(execSql, offlineCache);
  }
  offlineCache.set(destinationKey(listed), {
    createSignerUserId: durable.createSignerUserId,
    parentId: durable.parentId,
    rootContainerId: durable.rootContainerId,
    rootCreateSignerUserId: durable.rootCreateSignerUserId,
    systemSlot: durable.systemSlot,
  });
}

/**
 * Loads durable `verified_session_roots` into the offline-only lookup cache on
 * cold start (once per database connection unless invalidated by a reset).
 * Deliberately does NOT populate `rolesByDatabase` so online hydration still
 * runs full destination verification after a restart.
 */
export async function hydrateOfflineSessionRoles(
  execSql: ExecSql,
): Promise<void> {
  if (hydratedOfflineSessionDatabases.has(execSql)) return;
  const rows = await loadVerifiedSessionRoles(execSql);
  const offlineCache = new Map<string, OfflineSessionRole>();
  for (const row of rows) {
    offlineCache.set(
      destinationKey({
        id: row.containerId,
        organizationId: row.organizationId,
      }),
      {
        createSignerUserId: row.createSignerUserId,
        parentId: row.parentId,
        rootContainerId: row.rootContainerId,
        rootCreateSignerUserId: row.rootCreateSignerUserId,
        systemSlot: row.systemSlot,
      },
    );
  }
  offlineSessionRolesByDatabase.set(execSql, offlineCache);
  hydratedOfflineSessionDatabases.add(execSql);
}

function deleteKeysWithPrefix(
  map: Map<string, unknown> | undefined,
  prefix: string,
): void {
  if (!map) return;
  for (const key of [...map.keys()]) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

/** Drops in-memory verified destination and offline roles for a reset org. */
export function clearSessionRolesForOrganization(
  execSql: ExecSql,
  organizationId: string,
): void {
  const prefix = `${JSON.stringify([organizationId, ""])}`.slice(0, -3);
  deleteKeysWithPrefix(offlineSessionRolesByDatabase.get(execSql), prefix);
  const liveRoles = rolesByDatabase.get(execSql);
  deleteKeysWithPrefix(liveRoles?.fixed, prefix);
  deleteKeysWithPrefix(liveRoles?.ordinary, prefix);
}

/**
 * Throws a typed `KeyingVerificationError` when a verified destination role is
 * not a root whose epoch-1 `container.create` was signed by `sessionUserId`.
 */
export function assertVerifiedSessionRootRole(
  role: Pick<DestinationRole, "createSignerUserId" | "parentId" | "systemSlot">,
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
  role: Pick<DestinationRole, "createSignerUserId" | "parentId" | "systemSlot">,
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
 * Whether a remotely hydrated container has a verified role (from live
 * verification or durable offline `verified_session_roots`) proving it is a
 * root whose epoch-1 `container.create` was signed by `userId`.
 */
export function isVerifiedSessionRootContainer(
  execSql: ExecSql,
  container: DestinationIdentity,
  userId: string | null | undefined,
): boolean {
  const role =
    cachedDestinationRole(execSql, container) ??
    cachedOfflineSessionRole(execSql, container);
  return role !== undefined && isVerifiedSessionRootRole(role, userId);
}

/**
 * Whether a remotely hydrated system container has a verified role (from live
 * verification or durable offline `verified_session_roots`) proving both it
 * and its ancestor root were created by `userId` under `expectedRootId` for
 * `expectedSlot`.
 */
export function isVerifiedSessionSystemContainer(
  execSql: ExecSql,
  container: DestinationIdentity,
  input: {
    readonly expectedRootId: string | null | undefined;
    readonly expectedSlot: string;
    readonly userId: string | null | undefined;
  },
): boolean {
  if (!input.userId || !input.expectedRootId) return false;
  const role =
    cachedDestinationRole(execSql, container) ??
    cachedOfflineSessionRole(execSql, container);
  if (!role) return false;
  return (
    role.systemSlot === input.expectedSlot &&
    role.rootContainerId === input.expectedRootId &&
    role.parentId === input.expectedRootId &&
    role.createSignerUserId === input.userId &&
    role.rootCreateSignerUserId === input.userId
  );
}
