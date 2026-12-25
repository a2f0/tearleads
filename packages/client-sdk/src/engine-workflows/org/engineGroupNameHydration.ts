import type { OrganizationDirectoryAndGroups } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
} from "../engineLiveSyncCredentials";
import {
  type GroupNameState,
  groupNameRetryDelay,
  isGroupNameDue,
  nextGroupNameAttempt,
  nextGroupNameState,
  readGroupNames,
  shownGroupName,
} from "./engineGroupNameState";
import {
  resolvePolicyReader,
  resolvePolicyReaderSigners,
} from "./enginePolicyReader";
import {
  type EngineCollectedPolicySigner,
  type EngineOrgMetadataContainer,
  loadEngineOrgMetadataContainer,
  loadEnginePrincipalPolicyBundle,
  openEngineGroupName,
} from "./enginePolicyResolution";

const groupNamesByClient = new WeakMap<
  EngineClient,
  Map<string, GroupNameState>
>();
const inFlightGroupHydrationByClient = new WeakMap<
  EngineClient,
  Map<string, Promise<void>>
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

function getGroupNameCache(client: EngineClient): Map<string, GroupNameState> {
  return getClientMap(groupNamesByClient, client);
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
    const cache = getGroupNameCache(client);
    const key = groupNameCacheKey(groupId, stateHash);
    cache.set(
      key,
      nextGroupNameState(cache.get(key), { name, type: "opened" }),
    );
  }
}

/** Whether the group has its name already, or the engine says that nobody can read it. */
function isNameSettled(
  group: OrganizationDirectoryAndGroups["groups"][number],
): boolean {
  return group.isBuiltin || group.name.length > 0 || group.nameUnreadable;
}

function applyCachedGroupNames(
  directory: OrganizationDirectoryAndGroups,
  cache: ReadonlyMap<string, GroupNameState>,
): OrganizationDirectoryAndGroups {
  return {
    ...directory,
    groups: directory.groups.map((group) => {
      if (isNameSettled(group)) return group;
      const hash = group.currentState?.stateHash;
      const cached = hash
        ? cache.get(groupNameCacheKey(group.groupId, hash))
        : undefined;
      return { ...group, ...shownGroupName(cached) };
    }),
  };
}

/** The states of Admins and Members, who hold the key of the group names. */
function keyStatesOf(directory: OrganizationDirectoryAndGroups): string {
  return directory.groups
    .filter((group) => group.isBuiltin)
    .map((group) => group.currentState?.stateHash ?? "")
    .join("|");
}

/**
 * How long to wait at least before reading the names again that `groups` lack, or
 * null if none of them was missed.
 */
export function engineGroupNameRetryDelay(
  client: EngineClient,
  groups: OrganizationDirectoryAndGroups["groups"],
): number | null {
  const cache = getGroupNameCache(client);
  const states = groups.map(({ currentState, groupId }) =>
    cache.get(groupNameCacheKey(groupId, currentState?.stateHash ?? "")),
  );
  return groupNameRetryDelay(states, Date.now());
}

/**
 * Adds the names of the groups that the caller can read. A name that could not be
 * read yet stays empty, and `onMissed` gets the time to wait at least before the
 * next call.
 */
export async function hydrateEngineCustomGroupNames(
  input: HydrationInput & {
    readonly onMissed?: ((delayMs: number) => void) | undefined;
  },
): Promise<OrganizationDirectoryAndGroups> {
  try {
    return await hydrateDueGroupNames(input);
  } finally {
    const { client, directory } = input;
    const delay = engineGroupNameRetryDelay(client, directory.groups);
    if (delay !== null) input.onMissed?.(delay);
  }
}

async function hydrateDueGroupNames(
  input: HydrationInput,
): Promise<OrganizationDirectoryAndGroups> {
  const cache = getGroupNameCache(input.client);
  const keyStates = keyStatesOf(input.directory);
  const now = Date.now();
  const unresolved = input.directory.groups.filter((group) => {
    if (isNameSettled(group)) return false;
    const hash = group.currentState?.stateHash;
    return (
      typeof hash === "string" &&
      hash.length > 0 &&
      isGroupNameDue(
        cache.get(groupNameCacheKey(group.groupId, hash)),
        keyStates,
        now,
      )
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
    const before = unresolved.map(({ currentState, groupId }) => {
      const key = groupNameCacheKey(groupId, currentState?.stateHash ?? "");
      return { key, state: cache.get(key) };
    });
    task = runHydrateCustomGroupNames(input, cache, unresolved).finally(() => {
      inFlightMap.delete(batchKey);
      // A run may end before it comes to the names, for example offline.
      const left = before.filter(({ key, state }) => cache.get(key) === state);
      const keys = left.map(({ key }) => key);
      const attempt = nextGroupNameAttempt(cache, keys);
      const at = Date.now();
      for (const { key, state } of left) {
        const event = { at, attempt, keyStates, type: "missed" } as const;
        cache.set(key, nextGroupNameState(state, event));
      }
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

/**
 * What may bring the key that a name is sealed under, if the engine lacks it. A
 * cached container may predate the key. A device that has not synced yet opens the
 * container only once it has read Members, which everyone here is in.
 */
function groupNameKeySources(input: {
  readonly client: EngineClient;
  readonly containerState: MetadataContainerState;
  readonly directory: OrganizationDirectoryAndGroups;
  readonly organizationId: string;
  readonly signers: ReadonlyArray<EngineCollectedPolicySigner>;
}): Array<() => Promise<unknown>> {
  const { client, containerState, directory, organizationId, signers } = input;
  const sources: Array<() => Promise<unknown>> = [];
  if (containerState.wasCached) {
    sources.push(async () => {
      const cache = getClientMap(metadataContainerCacheByClient, client);
      cache.delete(organizationId);
      containerState.container = await loadEngineOrgMetadataContainer(
        client,
        organizationId,
      );
      cache.set(organizationId, containerState.container);
    });
  }
  const { memberGroupId } = directory;
  const members = directory.groups.find(
    (group) => group.groupId === memberGroupId,
  )?.currentState;
  if (members) {
    sources.push(() =>
      loadEnginePrincipalPolicyBundle({
        client,
        organizationId,
        pinnedStateHash: members.stateHash,
        principalId: memberGroupId,
        principalType: "group",
        signers,
      }),
    );
  }
  return sources;
}

async function runHydrateCustomGroupNames(
  input: HydrationInput,
  cache: Map<string, GroupNameState>,
  unresolved: ReadonlyArray<OrganizationDirectoryAndGroups["groups"][number]>,
): Promise<void> {
  const auth = await resolvePolicyReader(input).catch(() => null);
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
    signer: auth.signer.credentials,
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
  const { client, directory } = input;
  const { organizationId } = auth;
  const containerState = await loadOrGetCachedMetadataContainer(
    client,
    organizationId,
  );
  if (!containerState) return;
  const signers = await resolvePolicyReaderSigners({
    apiBaseUrl: input.apiBaseUrl,
    client: input.client,
    rootSigningFingerprint: auth.rootSigningFingerprint,
    runtime: auth.runtime,
    signer: auth.signer,
    userId: auth.userId,
  });
  const keySources = groupNameKeySources({
    client,
    containerState,
    directory,
    organizationId,
    signers,
  });
  const names = unresolved.flatMap(({ currentState, groupId }) => {
    if (!currentState) return [];
    return {
      key: groupNameCacheKey(groupId, currentState.stateHash),
      load: async () => {
        const bundle = await loadEnginePrincipalPolicyBundle({
          client,
          organizationId,
          pinnedStateHash: currentState.stateHash,
          principalId: groupId,
          principalType: "group",
          signers,
        });
        return () =>
          openEngineGroupName({
            bundle,
            callerKeys,
            client,
            container: containerState.container,
            organizationId,
          });
      },
    };
  });
  const keyStates = keyStatesOf(directory);
  await readGroupNames({ cache, keySources, keyStates, names });
  if (names.some(({ key }) => cache.get(key)?.status !== "opened")) {
    getClientMap(metadataContainerCacheByClient, client).delete(organizationId);
  }
}
