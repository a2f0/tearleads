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

type OfflineHydrationState =
  | { readonly status: "idle" }
  | { readonly status: "hydrating"; readonly promise: Promise<void> }
  | { readonly status: "hydrated" };

interface DestinationRoleStore {
  readonly fixed: Map<string, DestinationRole>;
  hydration: OfflineHydrationState;
  readonly offlineRoles: Map<string, OfflineSessionRole>;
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
      fixed: new Map(),
      hydration: { status: "idle" },
      offlineRoles: new Map(),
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

function cachedOfflineSessionRole(
  execSql: ExecSql,
  listed: DestinationIdentity,
): OfflineSessionRole | undefined {
  return storesByDatabase
    .get(resolveCanonicalExecSql(execSql))
    ?.offlineRoles.get(destinationKey(listed));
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
  store.offlineRoles.set(destinationKey(listed), {
    createSignerUserId: durable.createSignerUserId,
    parentId: durable.parentId,
    rootContainerId: durable.rootContainerId,
    rootCreateSignerUserId: durable.rootCreateSignerUserId,
    systemSlot: durable.systemSlot,
  });
  return true;
}

/**
 * Loads durable `verified_session_roots` into the offline-only lookup store
 * once per database connection (memoizing concurrent callers and merging
 * loaded rows without clobbering fresher live writes or reset removals).
 * Deliberately does NOT populate the live role maps so online hydration still
 * runs full destination verification after a restart.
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
        if (store.offlineRoles.has(key)) continue;
        store.offlineRoles.set(key, {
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
 * destination and offline roles so in-flight verifications cannot resurrect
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
  deleteKeysWithPrefix(store.offlineRoles, prefix);
  deleteKeysWithPrefix(store.fixed, prefix);
  deleteKeysWithPrefix(store.ordinary, prefix);
  for (const key of [...store.reportedReconcileIncidents]) {
    if (key.includes(`:${organizationId}:`)) {
      store.reportedReconcileIncidents.delete(key);
    }
  }
}

/**
 * Whether an online startup or root-lane hydration must run an unwatermarked
 * full root listing so the acknowledged remote root is cryptographically
 * verified: true when `verified_session_roots` has no verified role yet (e.g.
 * upgraded install or failed persist), or when pending stale-root recovery /
 * pre-login container folding requires a live in-memory verified role.
 */
export function acknowledgedRootNeedsVerification(state: {
  readonly containersById: ReadonlyMap<
    string,
    {
      readonly container: {
        readonly metadataDocumentId?: string | null | undefined;
        readonly organizationId?: string | null | undefined;
        readonly parentId: string | null;
        readonly systemSlot?: string | null | undefined;
      };
    }
  >;
  readonly runtime: {
    readonly auth: {
      readonly organizationId?: string | null | undefined;
      readonly rootContainerId?: string | null | undefined;
      readonly userId?: string | null | undefined;
    };
    readonly infra: { readonly execSql: ExecSql };
    readonly state: { readonly containerId: string | null };
  };
}): boolean {
  const { organizationId, rootContainerId, userId } = state.runtime.auth;
  if (!organizationId || !rootContainerId || !userId) return false;
  const rootEntry = state.containersById.get(rootContainerId);
  if (!rootEntry) return false;
  const { container } = rootEntry;
  if (
    container.parentId !== null ||
    container.systemSlot ||
    !container.metadataDocumentId ||
    container.organizationId !== organizationId
  ) {
    return false;
  }
  const identity = { id: rootContainerId, organizationId };
  if (
    !isVerifiedSessionRootContainer(
      state.runtime.infra.execSql,
      identity,
      userId,
    )
  ) {
    return true;
  }
  if (cachedDestinationRole(state.runtime.infra.execSql, identity)) {
    return false;
  }
  const activeContainerId = state.runtime.state.containerId;
  if (
    activeContainerId !== null &&
    !state.containersById.has(activeContainerId)
  ) {
    return true;
  }
  for (const entry of state.containersById.values()) {
    if (
      !entry.container.organizationId &&
      !entry.container.metadataDocumentId
    ) {
      return true;
    }
  }
  return false;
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
