import type {
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
} from "../../client";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  captureOpenRootIdentityBinding,
  runWithOptionalEngineRootIdentity,
} from "../auth/engineOpenIdentity";
import {
  buildSyncCredentialsPayload,
  installMissingSyncCredentials,
  resolveLiveSyncCallerKeys,
} from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { createClientListeners } from "./clientListeners";
import {
  type EngineOrgSessionOptions,
  signInForRequest,
} from "./engineOrgRequestSession";
import {
  type EngineOrgSigner,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";
import { runEngineRefreshRootLane } from "./engineRootRefreshWorkflow";

function failed(message: string, httpStatus: number | null = null) {
  return { httpStatus, message, status: "failed" } as const;
}

function failedRequest(error: unknown) {
  return failed(
    unknownErrorMessage(error),
    error instanceof EngineRemoteWorkflowError ? error.status : null,
  );
}

const FOLDER_LISTING_TIMEOUT_MS = 15_000;

const pauseListeners = createClientListeners();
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

export function subscribeEngineOrgSyncPauses(
  client: EngineClient,
  listener: () => void,
): () => void {
  return pauseListeners.subscribe(client, listener);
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
    const signIn = signInForRequest(client, options);
    if (signIn) {
      await signIn;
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
      return failed("Failed to update organization sync pause state.");
    }
    pauseListeners.notify(client);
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
      membershipsListeners.notify(client, updatedList);
    }
    return {
      membership,
      status: "updated",
    };
  } catch (error: unknown) {
    return failedRequest(error);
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

const membershipsListeners =
  createClientListeners<[memberships: ReadonlyArray<OrganizationMembership>]>();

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
  return membershipsListeners.subscribe(client, listener);
}

export async function listEngineUserOrganizations(
  client: EngineClient,
  options?: EngineOrgSessionOptions,
): Promise<OrganizationMembership[]> {
  const signIn = signInForRequest(client, options);
  if (signIn) await signIn;
  const data = await runEngineRemoteOrgWorkflow(client, {
    operation: "listUserOrganizations",
  });
  const memberships = readRecordField(data, "memberships");
  if (!Array.isArray(memberships)) return [];
  return memberships
    .map(parseOrganizationMembership)
    .filter((item): item is OrganizationMembership => item !== null);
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
  membershipsListeners.notify(client, memberships);
  return memberships;
}

async function resolveLeaveRequestSigner(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
) {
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
      rootSigningKeyFingerprint: credentials.rootSigningKeyFingerprint,
      signingPublicKeyBase64: signer.publicKeyBase64,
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
  const openRoot = captureOpenRootIdentityBinding(tearleads);
  const usesOpenRoot = author.signer.credentials.mode === "openRoot";
  const ask = async () => {
    const data = await runWithOptionalEngineRootIdentity(
      client,
      openRoot.identity,
      usesOpenRoot,
      openRoot.isCurrent,
      (hooks) =>
        runEngineRemoteOrgWorkflow(
          client,
          {
            ...encodeLeaveRequestSigner(author.signer, author.userId),
            operation: "leaveOrganization",
            organizationId,
          },
          hooks,
        ),
    );
    return readRecordField(data, "outcome") === "not_ready" ? null : data;
  };
  const data = await ask();
  if (data) return data;
  const { auth, crypto } = tearleads.runtime.input();
  const callerKeys = resolveLiveSyncCallerKeys(
    crypto,
    openRoot.identity.signingFingerprint,
  );
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: callerKeys.extraEncryptionKeys,
    openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
    organizationId: auth.organizationId ?? organizationId,
    signer: author.signer.credentials,
    userId: author.userId,
  });
  await installMissingSyncCredentials(client, credentials, openRoot);
  await listOrganizationFolders(client, organizationId);
  return ask();
}

function leaveOutcomeFromData(
  data: Readonly<Record<string, unknown>>,
): OrganizationLeaveRequestResult {
  const membership = parseOrganizationMembership(
    readRecordField(data, "membership"),
  );
  return membership
    ? { membership, status: "updated" }
    : failed("Unexpected leave-organization response.");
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
      return leaveOutcomeFromData(
        await runEngineRemoteOrgWorkflow(client, {
          operation: "leaveOrganization",
          organizationId,
          withdraw: true,
        }),
      );
    }
    const author = await resolveLeaveRequestSigner(
      client,
      tearleads,
      apiBaseUrl,
    );
    if (!author) return failed("Connect to ask to leave an organization.");
    const data = await askToLeave(client, tearleads, organizationId, author);
    return data
      ? leaveOutcomeFromData(data)
      : failed("Organization membership evidence is not synced locally yet.");
  } catch (error: unknown) {
    return failedRequest(error);
  }
}
