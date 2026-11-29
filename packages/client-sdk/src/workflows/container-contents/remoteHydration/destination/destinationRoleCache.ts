import { KeyingVerificationError } from "@tearleads/crypto";
import {
  loadVerifiedSessionRoles,
  type StoredVerifiedSessionRole,
  saveVerifiedSessionRole,
} from "../../../../data/persistence/container-contents/verifiedSessionRootPersistence";
import {
  type ExecSql,
  resolveCanonicalExecSql,
} from "../../../../data/sqlite/sqlSchema";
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
 * Durable verified creator record hydrated from `verified_session_roots`.
 * Written exclusively after full cryptographic destination verification, local
 * provisioning acknowledgement, or locally-signed system-child creation, and
 * consulted by cold-start destination lookups (`findRootContainerState` /
 * `lookupSystemContainerStateForRoot`) and post-merge same-org system folds so
 * unchanged watermarked roots and system children keep offline access across
 * restarts without forcing full re-listings (pre-auth merges and stale-root
 * recovery still require a live in-memory verified role; `resolveDestinationRole`
 * never reads it).
 */
interface DurableSessionRole {
  readonly createSignerUserId: string;
  readonly parentId: string | null;
  readonly rootContainerId: string;
  readonly rootCreateSignerUserId: string;
  readonly systemSlot: string | null;
}

type OfflineHydrationState =
  | { readonly status: "idle" }
  | { readonly status: "hydrating"; readonly promise: Promise<void> }
  | { readonly status: "hydrated" };

interface DestinationRoleStore {
  readonly durableRoles: Map<string, DurableSessionRole>;
  readonly fixed: Map<string, DestinationRole>;
  hydration: OfflineHydrationState;
  readonly ordinary: Map<string, DestinationRole>;
  readonly reportedReconcileIncidents: Set<string>;
  readonly resetEpochByOrg: Map<string, number>;
}

/** Roles are verified and cached under the container's id and organization. */
type DestinationIdentity = Pick<RemoteContainer, "id" | "organizationId">;
const storesByDatabase = new WeakMap<ExecSql, DestinationRoleStore>();
const MAX_ROLES = 1_000;
const MAX_REPORTED_RECONCILE_INCIDENTS = 256;

function destinationKey(identity: DestinationIdentity): string {
  return JSON.stringify([identity.organizationId, identity.id]);
}

function getOrCreateDestinationRoleStore(
  execSql: ExecSql,
): DestinationRoleStore {
  const canonical = resolveCanonicalExecSql(execSql);
  let store = storesByDatabase.get(canonical);
  if (!store) {
    store = {
      durableRoles: new Map(),
      fixed: new Map(),
      hydration: { status: "idle" },
      ordinary: new Map(),
      reportedReconcileIncidents: new Set(),
      resetEpochByOrg: new Map(),
    };
    storesByDatabase.set(canonical, store);
  }
  return store;
}

export function hasReportedReconcileIncident(
  execSql: ExecSql,
  key: string,
): boolean {
  return (
    storesByDatabase
      .get(resolveCanonicalExecSql(execSql))
      ?.reportedReconcileIncidents.has(key) ?? false
  );
}

export function recordReportedReconcileIncident(
  execSql: ExecSql,
  key: string,
): void {
  const reported =
    getOrCreateDestinationRoleStore(execSql).reportedReconcileIncidents;
  if (reported.size >= MAX_REPORTED_RECONCILE_INCIDENTS && !reported.has(key)) {
    const oldest = reported.values().next().value;
    if (oldest !== undefined) reported.delete(oldest);
  }
  reported.add(key);
}

export function clearReportedReconcileIncident(
  execSql: ExecSql,
  key: string,
): void {
  storesByDatabase
    .get(resolveCanonicalExecSql(execSql))
    ?.reportedReconcileIncidents.delete(key);
}

export function captureSessionRoleResetEpoch(
  execSql: ExecSql,
  organizationId: string,
): number {
  const canonical = resolveCanonicalExecSql(execSql);
  return (
    storesByDatabase.get(canonical)?.resetEpochByOrg.get(organizationId) ?? 0
  );
}

export function cachedDestinationRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
): DestinationRole | undefined {
  const store = storesByDatabase.get(resolveCanonicalExecSql(execSql));
  const key = destinationKey(listed);
  return store?.fixed.get(key) ?? store?.ordinary.get(key);
}

export function cachedDurableSessionRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
): DurableSessionRole | undefined {
  return storesByDatabase
    .get(resolveCanonicalExecSql(execSql))
    ?.durableRoles.get(destinationKey(listed));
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

export function needsDurableSessionRolePersist(
  execSql: ExecSql,
  listed: DestinationIdentity,
  role: DestinationRole,
): boolean {
  return (
    isEligibleDurableSessionRole(listed, role) !== null &&
    cachedDurableSessionRole(execSql, listed) === undefined
  );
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
  const store = getOrCreateDestinationRoleStore(execSql);
  // Ordinary directory growth must not evict root/system reconciliation roles.
  // Both buckets are bounded independently.
  const roles = role.parentId === undefined ? store.ordinary : store.fixed;
  const key = destinationKey(listed);
  if (roles.size >= MAX_ROLES && !roles.has(key)) {
    const oldest = roles.keys().next().value;
    if (oldest !== undefined) roles.delete(oldest);
  }
  roles.set(key, role);
}

/**
 * Durably records a verified non-metadata root or direct root system child
 * into `verified_session_roots` and the offline-only lookup cache, fenced by
 * the organization's reset epoch so an in-flight verification cannot resurrect
 * rows after a concurrent remote reset.
 */
export async function persistVerifiedSessionRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
  role: DestinationRole,
  expectedResetEpoch?: number | undefined,
): Promise<boolean> {
  const durable = isEligibleDurableSessionRole(listed, role);
  if (!durable) return false;
  const epoch =
    expectedResetEpoch ??
    captureSessionRoleResetEpoch(execSql, listed.organizationId);
  const isCurrent = () =>
    captureSessionRoleResetEpoch(execSql, listed.organizationId) === epoch;
  const written = await saveVerifiedSessionRole(execSql, durable, {
    isCurrent,
  });
  if (!written || !isCurrent()) return false;
  const store = getOrCreateDestinationRoleStore(execSql);
  store.durableRoles.set(destinationKey(listed), {
    createSignerUserId: durable.createSignerUserId,
    parentId: durable.parentId,
    rootContainerId: durable.rootContainerId,
    rootCreateSignerUserId: durable.rootCreateSignerUserId,
    systemSlot: durable.systemSlot,
  });
  return true;
}

/**
 * Loads durable `verified_session_roots` into the cold-start lookup store once
 * per database connection (memoizing concurrent callers and merging loaded
 * rows without clobbering fresher live writes or reset removals). Deliberately
 * does NOT populate the live role maps so online hydration still runs full
 * destination verification after a restart.
 */
export function hydrateOfflineSessionRoles(execSql: ExecSql): Promise<void> {
  const store = getOrCreateDestinationRoleStore(execSql);
  if (store.hydration.status === "hydrated") return Promise.resolve();
  if (store.hydration.status === "hydrating") return store.hydration.promise;
  const capturedResetEpochs = new Map(store.resetEpochByOrg);
  const promise = loadVerifiedSessionRoles(execSql)
    .then((rows) => {
      for (const row of rows) {
        const currentEpoch = store.resetEpochByOrg.get(row.organizationId) ?? 0;
        const beforeEpoch = capturedResetEpochs.get(row.organizationId) ?? 0;
        if (currentEpoch !== beforeEpoch) continue;
        const key = destinationKey({
          id: row.containerId,
          organizationId: row.organizationId,
        });
        if (store.durableRoles.has(key)) continue;
        store.durableRoles.set(key, {
          createSignerUserId: row.createSignerUserId,
          parentId: row.parentId,
          rootContainerId: row.rootContainerId,
          rootCreateSignerUserId: row.rootCreateSignerUserId,
          systemSlot: row.systemSlot,
        });
      }
      store.hydration = { status: "hydrated" };
    })
    .catch((error: unknown) => {
      store.hydration = { status: "idle" };
      throw error;
    });
  store.hydration = { promise, status: "hydrating" };
  return promise;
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

/**
 * Bumps the organization's reset epoch and drops in-memory verified
 * destination and durable roles so in-flight verifications cannot resurrect
 * rows cleared by a remote reset.
 */
export function clearSessionRolesForOrganization(
  execSql: ExecSql,
  organizationId: string,
): void {
  const store = getOrCreateDestinationRoleStore(execSql);
  store.resetEpochByOrg.set(
    organizationId,
    (store.resetEpochByOrg.get(organizationId) ?? 0) + 1,
  );
  const prefix = `${JSON.stringify([organizationId]).slice(0, -1)},`;
  deleteKeysWithPrefix(store.durableRoles, prefix);
  deleteKeysWithPrefix(store.fixed, prefix);
  deleteKeysWithPrefix(store.ordinary, prefix);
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
function isVerifiedSessionRootRole(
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
    cachedDurableSessionRole(execSql, container);
  return role !== undefined && isVerifiedSessionRootRole(role, userId);
}

/**
 * Classifies whether a remotely hydrated system container has a verified role
 * (from live verification or durable `verified_session_roots`) proving both it
 * and its ancestor root were created by `userId` under `expectedRootId` for
 * `expectedSlot`, lacks any cached/durable role yet (`"uncached"`), or has a
 * cached/durable role that fails verification (`"rejected"`).
 */
export function checkSessionSystemContainerVerification(
  execSql: ExecSql,
  container: DestinationIdentity,
  input: {
    readonly expectedRootId: string | null | undefined;
    readonly expectedSlot: string;
    readonly userId: string | null | undefined;
  },
): "verified" | "uncached" | "rejected" {
  if (!input.userId || !input.expectedRootId) return "rejected";
  const role =
    cachedDestinationRole(execSql, container) ??
    cachedDurableSessionRole(execSql, container);
  if (!role) return "uncached";
  return role.systemSlot === input.expectedSlot &&
    role.rootContainerId === input.expectedRootId &&
    role.parentId === input.expectedRootId &&
    role.createSignerUserId === input.userId &&
    role.rootCreateSignerUserId === input.userId
    ? "verified"
    : "rejected";
}

/**
 * Whether a remotely hydrated system container has a verified role (from live
 * verification or durable `verified_session_roots`) proving both it and its
 * ancestor root were created by `userId` under `expectedRootId` for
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
  return (
    checkSessionSystemContainerVerification(execSql, container, input) ===
    "verified"
  );
}
