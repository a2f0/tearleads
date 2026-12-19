import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "../engineLiveSyncCredentials";
import {
  collectEnginePolicySigners,
  type EngineOrgMetadataContainer,
  loadEngineOrgMetadataContainer,
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
  openEngineGroupName,
} from "./enginePolicyResolution";

const hydratedGroupNamesByClient = new WeakMap<
  EngineClient,
  Map<string, string | null>
>();
const inFlightGroupHydrationByClient = new WeakMap<
  EngineClient,
  Map<string, Promise<void>>
>();
const adminsAuthorityCacheByClient = new WeakMap<
  EngineClient,
  Map<string, Readonly<Record<string, unknown>>>
>();
const metadataContainerCacheByClient = new WeakMap<
  EngineClient,
  Map<string, EngineOrgMetadataContainer>
>();

function getClientMap<V>(
  store: WeakMap<EngineClient, Map<string, V>>,
  client: EngineClient,
): Map<string, V> {
  let map = store.get(client);
  if (!map) {
    map = new Map();
    store.set(client, map);
  }
  return map;
}

function getGroupNameCache(client: EngineClient): Map<string, string | null> {
  return getClientMap(hydratedGroupNamesByClient, client);
}

function groupNameCacheKey(groupId: string, stateHash: string): string {
  return `${groupId}:${stateHash}`;
}

export function cacheEngineCustomGroupName(
  client: EngineClient,
  groupId: string,
  stateHash: string,
  name: string,
): void {
  if (name.length > 0 && stateHash.length > 0) {
    getGroupNameCache(client).set(groupNameCacheKey(groupId, stateHash), name);
  }
}

function applyCachedGroupNames(
  directory: OrganizationDirectoryAndGroups,
  cache: ReadonlyMap<string, string | null>,
): OrganizationDirectoryAndGroups {
  return {
    ...directory,
    groups: directory.groups.map((group) => {
      if (group.isBuiltin || group.name.length > 0) return group;
      const hash = group.currentState?.stateHash;
      const cached = hash
        ? cache.get(groupNameCacheKey(group.groupId, hash))
        : undefined;
      return typeof cached === "string" && cached.length > 0
        ? { ...group, name: cached, nameUnreadable: false }
        : group;
    }),
  };
}

export async function hydrateEngineCustomGroupNames(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly directory: OrganizationDirectoryAndGroups;
  readonly tearleads: Tearleads;
}): Promise<OrganizationDirectoryAndGroups> {
  const cache = getGroupNameCache(input.client);
  const unresolved = input.directory.groups.filter((group) => {
    if (group.isBuiltin || group.name.length > 0) return false;
    const hash = group.currentState?.stateHash;
    return (
      typeof hash === "string" &&
      hash.length > 0 &&
      !cache.has(groupNameCacheKey(group.groupId, hash))
    );
  });
  if (unresolved.length === 0) {
    return applyCachedGroupNames(input.directory, cache);
  }
  const batchKey = unresolved
    .map((g) => `${g.groupId}:${g.currentState?.stateHash ?? ""}`)
    .sort()
    .join("|");
  const inFlightMap = getClientMap(
    inFlightGroupHydrationByClient,
    input.client,
  );
  let task = inFlightMap.get(batchKey);
  if (!task) {
    task = runHydrateCustomGroupNames(input, cache, unresolved).finally(() => {
      inFlightMap.delete(batchKey);
    });
    inFlightMap.set(batchKey, task);
  }
  await task;
  return applyCachedGroupNames(input.directory, cache);
}

interface HydrationInput {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly directory: OrganizationDirectoryAndGroups;
  readonly tearleads: Tearleads;
}

interface MetadataContainerState {
  container: EngineOrgMetadataContainer;
  wasCached: boolean;
}

function resolveHydrationAuthContext(tearleads: Tearleads) {
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const rootSigningFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  const liveSigner = resolveSignerMaterial(
    runtime.crypto,
    rootSigningFingerprint,
  );
  if (
    !runtime.auth.isAuthenticated ||
    !organizationId ||
    !userId ||
    !rootSigningFingerprint ||
    !liveSigner
  ) {
    return null;
  }
  return {
    liveSigner,
    organizationId,
    rootSigningFingerprint,
    runtime,
    userId,
  };
}

type OrgMetadataCallerKeys = Parameters<
  typeof openEngineGroupName
>[0]["callerKeys"];

async function loadOrGetCachedMetadataContainer(
  client: EngineClient,
  organizationId: string,
): Promise<MetadataContainerState | null> {
  const cache = getClientMap(metadataContainerCacheByClient, client);
  const cached = cache.get(organizationId);
  if (cached) {
    return { container: cached, wasCached: true };
  }
  try {
    const container = await loadEngineOrgMetadataContainer(
      client,
      organizationId,
    );
    cache.set(organizationId, container);
    return { container, wasCached: false };
  } catch {
    return null;
  }
}

async function resolveHydrationPolicySigners(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly directoryUsers: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly liveSigner: NonNullable<ReturnType<typeof resolveSignerMaterial>>;
  readonly rootSigningFingerprint: string;
  readonly runtime: ReturnType<Tearleads["runtime"]["input"]>;
  readonly userId: string;
}) {
  const {
    apiBaseUrl,
    client,
    directoryUsers,
    liveSigner,
    rootSigningFingerprint,
    runtime,
    userId,
  } = input;
  const signerFingerprint = await toFingerprint(liveSigner.publicKey);
  const callerDeviceSigner = runtime.crypto.artifactSigner
    ? {
        fingerprint: signerFingerprint,
        publicKeyBase64: bytesToBase64(liveSigner.publicKey),
        userId,
      }
    : null;
  return collectEnginePolicySigners({
    apiBaseUrl,
    callerDeviceSigner,
    callerRootSigner: {
      signingKeyFingerprint: rootSigningFingerprint,
      signingPublicKeyBase64: runtime.crypto.signingKeyPair
        ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
        : null,
      userId,
    },
    client,
    directoryUsers,
  });
}

async function resolveAdminsExternalAuthority(input: {
  readonly client: EngineClient;
  readonly directory: OrganizationDirectoryAndGroups;
  readonly organizationId: string;
  readonly signers: Awaited<ReturnType<typeof collectEnginePolicySigners>>;
}): Promise<Readonly<Record<string, unknown>> | undefined> {
  const { client, directory, organizationId, signers } = input;
  const adminsGroup = directory.groups.find(
    (group) => group.isBuiltin && group.groupId !== directory.memberGroupId,
  );
  if (!adminsGroup) {
    return undefined;
  }
  const adminsHash = adminsGroup.currentState?.stateHash;
  const authCache = getClientMap(adminsAuthorityCacheByClient, client);
  const authKey = adminsHash ? `${adminsGroup.groupId}:${adminsHash}` : null;
  const cachedAuth = authKey ? authCache.get(authKey) : undefined;
  if (cachedAuth) {
    return cachedAuth;
  }
  try {
    const adminsHistory = await loadEnginePrincipalPolicyHistory({
      client,
      organizationId,
      ...(adminsHash ? { pinnedStateHash: adminsHash } : {}),
      principalId: adminsGroup.groupId,
      principalType: "group",
      signers,
    });
    const authority = adminsHistory.externalAuthority;
    if (authKey && authority) {
      authCache.set(authKey, authority);
    }
    return authority;
  } catch {
    // Proceed without external authority if Admins history is unavailable.
    return undefined;
  }
}

/** A cached container may predate the key that a new name is sealed under. */
async function openGroupNameWithContainerRefresh(input: {
  readonly bundle: Awaited<ReturnType<typeof loadEnginePrincipalPolicyBundle>>;
  readonly callerKeys: OrgMetadataCallerKeys;
  readonly client: EngineClient;
  readonly containerState: MetadataContainerState;
  readonly organizationId: string;
}): Promise<string> {
  const { bundle, callerKeys, client, containerState, organizationId } = input;
  const open = () =>
    openEngineGroupName({
      bundle,
      callerKeys,
      client,
      container: containerState.container,
      organizationId,
    });
  try {
    return await open();
  } catch (openError: unknown) {
    if (!containerState.wasCached) throw openError;
    const cache = getClientMap(metadataContainerCacheByClient, client);
    cache.delete(organizationId);
    containerState.container = await loadEngineOrgMetadataContainer(
      client,
      organizationId,
    );
    cache.set(organizationId, containerState.container);
    containerState.wasCached = false;
    return open();
  }
}

async function hydrateSingleGroupName(input: {
  readonly adminsExternalAuthority:
    | Readonly<Record<string, unknown>>
    | undefined;
  readonly cache: Map<string, string | null>;
  readonly callerKeys: OrgMetadataCallerKeys;
  readonly client: EngineClient;
  readonly containerState: MetadataContainerState;
  readonly group: OrganizationDirectoryAndGroups["groups"][number];
  readonly organizationId: string;
  readonly signers: Awaited<ReturnType<typeof collectEnginePolicySigners>>;
}): Promise<void> {
  const {
    adminsExternalAuthority,
    cache,
    callerKeys,
    client,
    containerState,
    group,
    organizationId,
    signers,
  } = input;
  const stateHash = group.currentState?.stateHash;
  if (!stateHash) return;
  const key = groupNameCacheKey(group.groupId, stateHash);
  if (cache.has(key)) return;
  try {
    const bundle = await loadEnginePrincipalPolicyBundle({
      client,
      ...(adminsExternalAuthority
        ? { externalAuthority: adminsExternalAuthority }
        : {}),
      organizationId,
      pinnedStateHash: stateHash,
      principalId: group.groupId,
      principalType: "group",
      signers,
    });
    const name = await openGroupNameWithContainerRefresh({
      bundle,
      callerKeys,
      client,
      containerState,
      organizationId,
    });
    cache.set(key, name);
  } catch {
    getClientMap(metadataContainerCacheByClient, client).delete(organizationId);
    cache.set(key, null);
  }
}

async function runHydrateCustomGroupNames(
  input: HydrationInput,
  cache: Map<string, string | null>,
  unresolved: ReadonlyArray<OrganizationDirectoryAndGroups["groups"][number]>,
): Promise<void> {
  const auth = resolveHydrationAuthContext(input.tearleads);
  if (!auth) return;
  try {
    await ensureAuthenticatedEngineSyncSession(
      input.client,
      input.apiBaseUrl,
      input.tearleads,
    );
  } catch {
    return;
  }
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(auth.runtime.crypto),
    organizationId: auth.organizationId,
    signer: auth.liveSigner,
    userId: auth.userId,
  });
  const readModelRes = await input.client.dispatch({
    method: "getOrgReadModel",
    organizationId: auth.organizationId,
    requesterUserId: auth.userId,
  });
  if (readModelRes.kind !== "orgReadModel" || !readModelRes.readModel.state) {
    return;
  }
  const callerKeys = credentials.callerKeys ?? {};
  const containerState = await loadOrGetCachedMetadataContainer(
    input.client,
    auth.organizationId,
  );
  if (!containerState) return;
  const signers = await resolveHydrationPolicySigners({
    apiBaseUrl: input.apiBaseUrl,
    client: input.client,
    directoryUsers: readModelRes.readModel.directoryUsers,
    liveSigner: auth.liveSigner,
    rootSigningFingerprint: auth.rootSigningFingerprint,
    runtime: auth.runtime,
    userId: auth.userId,
  });
  const adminsExternalAuthority = await resolveAdminsExternalAuthority({
    client: input.client,
    directory: input.directory,
    organizationId: auth.organizationId,
    signers,
  });
  for (const group of unresolved) {
    await hydrateSingleGroupName({
      adminsExternalAuthority,
      cache,
      callerKeys,
      client: input.client,
      containerState,
      group,
      organizationId: auth.organizationId,
      signers,
    });
  }
}
