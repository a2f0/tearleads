import type {
  EngineClient,
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
  RootRequestOutcome,
  Tearleads,
} from "@tearleads/client-sdk";
import type { EngineRemotePrincipalSignerInput } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import {
  type PendingBlobDeletionsResponse,
  PendingBlobDeletionsResponseSchema,
} from "@tearleads/validators/response";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { listEngineLocalOrganizations } from "./engineLocalOrganizations";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "./engineRemoteWorkflow";

export { listEngineLocalOrganizations };

const pauseListenersByClient = new WeakMap<EngineClient, Set<() => void>>();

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
): Promise<OrganizationSyncPauseResult> {
  try {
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
    const cachedList = cachedMembershipsByClient.get(client);
    const cached = cachedList?.find(
      (entry) => entry.organizationId === response.organizationId,
    );
    const membership: OrganizationMembership = cached
      ? { ...cached, syncPaused: response.paused }
      : {
          isPersonalOrganizationOwner: false,
          leaveRequestedAt: null,
          organizationId: response.organizationId,
          syncPaused: response.paused,
        };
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
      httpStatus: null,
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
): Promise<OrganizationMembership[]> {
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
): Promise<OrganizationMembership[]> {
  const seq = (membershipsRefreshSeqByClient.get(client) ?? 0) + 1;
  membershipsRefreshSeqByClient.set(client, seq);
  const memberships = await listEngineUserOrganizations(client);
  if (membershipsRefreshSeqByClient.get(client) !== seq) {
    return [...(cachedMembershipsByClient.get(client) ?? memberships)];
  }
  cachedMembershipsByClient.set(client, memberships);
  notifyEngineUserOrganizations(client, memberships);
  return memberships;
}

function resolveEnginePrincipalSigner(
  tearleads: Tearleads,
): EngineRemotePrincipalSignerInput | null {
  const runtime = tearleads.runtime.input();
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  if (!userId) return null;
  const deviceSigner = runtime.crypto.artifactSigner;
  if (deviceSigner?.publicKey) {
    return {
      deviceId: deviceSigner.deviceName,
      signingPublicKeyBase64: bytesToBase64(deviceSigner.publicKey),
      signingSecretKeyBase64: bytesToBase64(deviceSigner.privateKey),
      userId,
    };
  }
  const signingKeyPair =
    runtime.crypto.signingKeyPair ?? tearleads.identity.signingKeyPair;
  if (!signingKeyPair) return null;
  return {
    deviceId: "root",
    signingPublicKeyBase64: bytesToBase64(signingKeyPair.signingPublicKey),
    signingSecretKeyBase64: bytesToBase64(signingKeyPair.signingPrivateKey),
    userId,
  };
}

export async function setEngineOrganizationLeaveRequested(
  client: EngineClient,
  tearleads: Tearleads,
  organizationId: string,
  requested: boolean,
): Promise<OrganizationLeaveRequestResult> {
  try {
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

    const signer = resolveEnginePrincipalSigner(tearleads);
    if (!signer) {
      return {
        httpStatus: null,
        message: "Connect to ask to leave an organization.",
        status: "failed",
      };
    }

    const readModelRes = await client.dispatch({
      method: "getOrgReadModel",
      organizationId,
      requesterUserId: signer.userId,
    });
    const readModel =
      readModelRes.kind === "orgReadModel" ? readModelRes.readModel : null;
    const memberGroupId = readModel?.state?.memberGroupId ?? null;
    const memberGroup = readModel?.groups.find(
      (group) => group.groupId === memberGroupId,
    );
    const stateHash =
      memberGroup?.stateHash ?? readModel?.state?.memberGroupStateHash ?? null;
    const keyFingerprint = readModel?.state?.organizationKeyFingerprint ?? null;
    if (
      !memberGroupId ||
      !stateHash ||
      !keyFingerprint ||
      memberGroup?.stateVersion === null ||
      memberGroup?.stateVersion === undefined ||
      memberGroup?.keyEpoch === null ||
      memberGroup?.keyEpoch === undefined
    ) {
      return {
        httpStatus: null,
        message: "Organization membership evidence is not synced locally yet.",
        status: "failed",
      };
    }

    const data = await runEngineRemoteOrgWorkflow(client, {
      membersHead: {
        keyEpoch: memberGroup.keyEpoch,
        keyFingerprint,
        principalId: memberGroupId,
        stateHash,
        version: memberGroup.stateVersion,
      },
      operation: "leaveOrganization",
      organizationId,
      signer,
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
): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>> {
  try {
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
