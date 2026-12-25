import { bytesToBase64 } from "@tearleads/encoding";
import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import {
  type PendingBlobDeletionsResponse,
  PendingBlobDeletionsResponseSchema,
} from "@tearleads/validators/response";
import type {
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
} from "../../client";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import type { RootRequestOutcome } from "../../workflows/root";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  buildSyncCredentialsPayload,
  installMissingSyncCredentials,
  resolveEncryptionSecretKeys,
} from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  type EngineOrgSigner,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";
import { runEngineRefreshRootLane } from "./engineRootRefreshWorkflow";

export interface EngineOrgSessionOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly tearleads?: Tearleads | undefined;
}

const FOLDER_LISTING_TIMEOUT_MS = 15_000;

const pauseListenersByClient = new WeakMap<EngineClient, Set<() => void>>();
const inFlightReadModelSyncByClient = new WeakMap<
  EngineClient,
  Map<string, Promise<void>>
>();

export async function syncEngineOrgReadModelOnce(
  client: EngineClient,
  organizationId: string,
  requesterUserId: string,
  options: { readonly onlyIfMissing?: boolean | undefined } = {},
): Promise<void> {
  let byKey = inFlightReadModelSyncByClient.get(client);
  if (!byKey) {
    byKey = new Map();
    inFlightReadModelSyncByClient.set(client, byKey);
  }
  const key = `${organizationId}\u0000${requesterUserId}`;
  const existing = byKey.get(key);
  if (existing) {
    return existing;
  }
  const run = (async () => {
    if (options.onlyIfMissing) {
      const check = await client.dispatch({
        method: "getOrgReadModel",
        organizationId,
        requesterUserId,
      });
      if (check.kind === "orgReadModel" && check.readModel.state) {
        return;
      }
    }
    await runEngineRemoteOrgWorkflow(client, {
      operation: "syncReadModel",
      organizationId,
      requesterUserId,
    });
  })().finally(() => {
    if (byKey.get(key) === run) {
      byKey.delete(key);
    }
  });
  byKey.set(key, run);
  return run;
}

function notifyEngineOrgSyncPauses(client: EngineClient): void {
  const listeners = pauseListenersByClient.get(client);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Listener errors must not break sibling subscribers.
    }
  }
}

export function subscribeEngineOrgSyncPauses(
  client: EngineClient,
  listener: () => void,
): () => void {
  let listeners = pauseListenersByClient.get(client);
  if (!listeners) {
    listeners = new Set();
    pauseListenersByClient.set(client, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function listEngineOrgSyncPauses(
  client: EngineClient,
): Promise<ReadonlySet<string>> {
  const response = await client.dispatch({ method: "listOrgSyncPauses" });
  if (response.kind !== "orgSyncPauses") {
    return new Set();
  }
  return new Set(response.pauses.pausedOrganizationIds);
}

export async function setEngineOrgSyncPause(
  client: EngineClient,
  organizationId: string,
  paused: boolean,
  options?: EngineOrgSessionOptions,
): Promise<OrganizationSyncPauseResult> {
  try {
    let remoteMembership: OrganizationMembership | null = null;
    if (options?.tearleads && options.apiBaseUrl) {
      await ensureAuthenticatedEngineSyncSession(
        client,
        options.apiBaseUrl,
        options.tearleads,
      );
      const data = await runEngineRemoteOrgWorkflow(client, {
        operation: "updateOrganizationMembership",
        organizationId,
        syncPaused: paused,
      });
      remoteMembership = parseOrganizationMembership(
        readRecordField(data, "membership"),
      );
    }
    const response = await client.dispatch({
      method: "setOrgSyncPause",
      organizationId,
      paused,
    });
    if (response.kind !== "orgSyncPauseUpdated") {
      return {
        httpStatus: null,
        message: "Failed to update organization sync pause state.",
        status: "failed",
      };
    }
    notifyEngineOrgSyncPauses(client);
    if (!response.paused) {
      await client.dispatch({ method: "syncNow" }).catch(() => undefined);
    }
    const cachedList = cachedMembershipsByClient.get(client);
    const cached = cachedList?.find(
      (entry) => entry.organizationId === response.organizationId,
    );
    const membership: OrganizationMembership =
      remoteMembership ??
      (cached
        ? { ...cached, syncPaused: response.paused }
        : {
            isPersonalOrganizationOwner: false,
            leaveRequestedAt: null,
            organizationId: response.organizationId,
            syncPaused: response.paused,
          });
    if (cachedList && cached) {
      const updatedList = cachedList.map((entry) =>
        entry.organizationId === response.organizationId ? membership : entry,
      );
      cachedMembershipsByClient.set(client, updatedList);
      notifyEngineUserOrganizations(client, updatedList);
    }
    return {
      membership,
      status: "updated",
    };
  } catch (error: unknown) {
    return {
      httpStatus:
        error instanceof EngineRemoteWorkflowError ? error.status : null,
      message: unknownErrorMessage(error),
      status: "failed",
    };
  }
}

function parseOrganizationMembership(
  value: unknown,
): OrganizationMembership | null {
  if (!isPlainRecord(value)) return null;
  const organizationId = readRecordField(value, "organizationId");
  if (typeof organizationId !== "string") return null;
  const leaveRequestedAt = readRecordField(value, "leaveRequestedAt");
  return {
    isPersonalOrganizationOwner: Boolean(
      readRecordField(value, "isPersonalOrganizationOwner"),
    ),
    leaveRequestedAt:
      typeof leaveRequestedAt === "string" ? leaveRequestedAt : null,
    organizationId,
    syncPaused: Boolean(readRecordField(value, "syncPaused")),
  };
}

const membershipsListenersByClient = new WeakMap<
  EngineClient,
  Set<(memberships: ReadonlyArray<OrganizationMembership>) => void>
>();

const cachedMembershipsByClient = new WeakMap<
  EngineClient,
  ReadonlyArray<OrganizationMembership>
>();

const membershipsRefreshSeqByClient = new WeakMap<EngineClient, number>();

export function getCachedEngineUserOrganizations(
  client: EngineClient,
): ReadonlyArray<OrganizationMembership> | null {
  return cachedMembershipsByClient.get(client) ?? null;
}

export function subscribeEngineUserOrganizations(
  client: EngineClient,
  listener: (memberships: ReadonlyArray<OrganizationMembership>) => void,
): () => void {
  let listeners = membershipsListenersByClient.get(client);
  if (!listeners) {
    listeners = new Set();
    membershipsListenersByClient.set(client, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function listEngineUserOrganizations(
  client: EngineClient,
  options?: EngineOrgSessionOptions,
): Promise<OrganizationMembership[]> {
  if (options?.tearleads && options.apiBaseUrl) {
    await ensureAuthenticatedEngineSyncSession(
      client,
      options.apiBaseUrl,
      options.tearleads,
    );
  }
  const data = await runEngineRemoteOrgWorkflow(client, {
    operation: "listUserOrganizations",
  });
  const memberships = readRecordField(data, "memberships");
  if (!Array.isArray(memberships)) return [];
  return memberships
    .map(parseOrganizationMembership)
    .filter((item): item is OrganizationMembership => item !== null);
}

function notifyEngineUserOrganizations(
  client: EngineClient,
  memberships: ReadonlyArray<OrganizationMembership>,
): void {
  const listeners = membershipsListenersByClient.get(client);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener(memberships);
    } catch {
      // Listener errors must not break sibling subscribers.
    }
  }
}

export async function refreshEngineUserOrganizations(
  client: EngineClient,
  options?: EngineOrgSessionOptions,
): Promise<OrganizationMembership[]> {
  const seq = (membershipsRefreshSeqByClient.get(client) ?? 0) + 1;
  membershipsRefreshSeqByClient.set(client, seq);
  const memberships = await listEngineUserOrganizations(client, options);
  if (membershipsRefreshSeqByClient.get(client) !== seq) {
    return [...(cachedMembershipsByClient.get(client) ?? memberships)];
  }
  cachedMembershipsByClient.set(client, memberships);
  notifyEngineUserOrganizations(client, memberships);
  return memberships;
}

async function resolveLeaveRequestSigner(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
): Promise<{
  readonly signer: EngineOrgSigner;
  readonly userId: string;
} | null> {
  const runtime = tearleads.runtime.input();
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  if (!userId) return null;
  const signer = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto: runtime.crypto.signingKeyPair ? runtime.crypto : tearleads.identity,
    rootFingerprint: tearleads.identity.signingFingerprint,
    userId,
  });
  return signer && { signer, userId };
}

/** The part of a leave request that says who signs it. */
function encodeLeaveRequestSigner(signer: EngineOrgSigner, userId: string) {
  const { credentials } = signer;
  if (credentials.mode === "enrolled") {
    return { actor: { kind: "enrolledDevice" }, userId } as const;
  }
  return {
    signer: {
      deviceId: "root",
      signingPublicKeyBase64: signer.publicKeyBase64,
      signingSecretKeyBase64: bytesToBase64(credentials.secretKey),
      userId,
    },
  } as const;
}

/**
 * Has the folders of an organization listed. A device that has met nobody there learns from
 * them who may sign for it.
 */
export async function listOrganizationFolders(
  client: EngineClient,
  organizationId: string,
): Promise<void> {
  await runEngineRefreshRootLane(client, {
    organizationId,
    timeoutMs: FOLDER_LISTING_TIMEOUT_MS,
  });
}

/**
 * Files the signed request. Returns null if this device does not know the organization's
 * folders, as in the first moments of a new device, and does not learn of them now.
 */
async function askToLeave(
  client: EngineClient,
  tearleads: Tearleads,
  organizationId: string,
  author: { readonly signer: EngineOrgSigner; readonly userId: string },
) {
  const ask = async () => {
    const data = await runEngineRemoteOrgWorkflow(client, {
      ...encodeLeaveRequestSigner(author.signer, author.userId),
      operation: "leaveOrganization",
      organizationId,
    });
    return readRecordField(data, "outcome") === "not_ready" ? null : data;
  };
  const data = await ask();
  if (data) return data;
  const { auth, crypto } = tearleads.runtime.input();
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(crypto),
    organizationId: auth.organizationId ?? organizationId,
    signer: author.signer.credentials,
    userId: author.userId,
  });
  await installMissingSyncCredentials(client, credentials);
  await listOrganizationFolders(client, organizationId);
  return ask();
}

export async function setEngineOrganizationLeaveRequested(
  client: EngineClient,
  tearleads: Tearleads,
  organizationId: string,
  requested: boolean,
  apiBaseUrl: string | undefined,
): Promise<OrganizationLeaveRequestResult> {
  try {
    if (apiBaseUrl) {
      await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
    }
    if (!requested) {
      const data = await runEngineRemoteOrgWorkflow(client, {
        operation: "leaveOrganization",
        organizationId,
        withdraw: true,
      });
      const membership = parseOrganizationMembership(
        readRecordField(data, "membership"),
      );
      if (!membership) {
        return {
          httpStatus: null,
          message: "Unexpected leave-organization response.",
          status: "failed",
        };
      }
      return { membership, status: "updated" };
    }

    const author = await resolveLeaveRequestSigner(
      client,
      tearleads,
      apiBaseUrl,
    );
    if (!author) {
      return {
        httpStatus: null,
        message: "Connect to ask to leave an organization.",
        status: "failed",
      };
    }

    const data = await askToLeave(client, tearleads, organizationId, author);
    if (!data) {
      return {
        httpStatus: null,
        message: "Organization membership evidence is not synced locally yet.",
        status: "failed",
      };
    }
    const membership = parseOrganizationMembership(
      readRecordField(data, "membership"),
    );
    if (!membership) {
      return {
        httpStatus: null,
        message: "Unexpected leave-organization response.",
        status: "failed",
      };
    }
    return { membership, status: "updated" };
  } catch (error: unknown) {
    return {
      httpStatus:
        error instanceof EngineRemoteWorkflowError ? error.status : null,
      message: unknownErrorMessage(error),
      status: "failed",
    };
  }
}

export async function listEnginePendingBlobDeletions(
  client: EngineClient,
  organizationId: string,
  query?: PendingBlobDeletionsQuery,
  options?: EngineOrgSessionOptions,
): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>> {
  try {
    if (options?.tearleads && options.apiBaseUrl) {
      await ensureAuthenticatedEngineSyncSession(
        client,
        options.apiBaseUrl,
        options.tearleads,
      );
    }
    const data = await runEngineRemoteOrgWorkflow(client, {
      ...(query?.cursor ? { cursor: query.cursor } : {}),
      ...(query?.limit !== undefined ? { limit: query.limit } : {}),
      operation: "listPendingBlobDeletions",
      organizationId,
    });
    return {
      data: PendingBlobDeletionsResponseSchema.parse(data),
      ok: true,
    };
  } catch (error: unknown) {
    return {
      message: unknownErrorMessage(error),
      ok: false,
      status: error instanceof EngineRemoteWorkflowError ? error.status : null,
    };
  }
}
