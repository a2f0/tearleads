import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { callerDeviceSignerOf, type EngineOrgSigner } from "./engineOrgSigner";
import {
  collectEnginePolicySigners,
  loadEnginePrincipalPolicyHistory,
  parseEngineOrgAuthorityDescriptor,
} from "./enginePolicyResolution";
import { runEngineRefreshRootLane } from "./engineRootRefreshWorkflow";

const ORG_METADATA_SYNC_TIMEOUT_MS = 15_000;
const ORG_METADATA_QUIET_POLL_MS = 25;
const ORG_METADATA_ACTIVE_POLL_MS = 50;

type OrgMetadataRootState = "verified" | "claimed" | "missing";

function isActiveAuthenticatedSync(status: EngineWasmSyncStatus): boolean {
  return status.lifecycle === "active" && status.authenticated;
}

function isMetadataDiscoveryQuiet(status: EngineWasmSyncStatus): boolean {
  return (
    status.pendingHttpRequestId === null &&
    status.sessionStanding !== "renewing" &&
    status.pendingDocumentSyncs.length === 0 &&
    status.discoveryHttpInFlight !== true &&
    status.rootRefreshInProgress !== true
  );
}

async function readActiveSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const res = await client.dispatch({ method: "syncStatus" }).catch(() => null);
  if (res?.kind !== "syncStatus" || !isActiveAuthenticatedSync(res.status)) {
    return null;
  }
  return res.status;
}

async function inspectOrgMetadataRoot(
  client: EngineClient,
  organizationId: string,
  metadataSlot: string,
): Promise<OrgMetadataRootState> {
  const res = await client
    .dispatch({ method: "listContainers", organizationId })
    .catch(() => null);
  if (res?.kind !== "containers") {
    return "missing";
  }
  const matching = res.containers.filter(
    (item) =>
      item.organizationId === organizationId &&
      item.systemSlot === metadataSlot,
  );
  if (matching.some((item) => item.claimedSystemSlot === undefined)) {
    return "verified";
  }
  return matching.length > 0 ? "claimed" : "missing";
}

function waitForStatusOrDelay(
  client: EngineClient,
  delayMs: number,
): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    resolve();
  };
  const unsubscribe = client.onSyncStatus(finish);
  if (settled) {
    unsubscribe();
    return promise;
  }
  const timer = setTimeout(finish, delayMs);
  return promise.finally(() => {
    clearTimeout(timer);
    unsubscribe();
  });
}

type MetadataWaitState =
  | { readonly status: "awaiting-sync" }
  | { readonly status: "nudged" }
  | { readonly status: "quiet-once" }
  | { readonly status: "done" };

type MetadataWaitEvent = "verified" | "inactive" | "busy" | "quiet";

type MetadataWaitAction =
  | "wait-active"
  | "nudge-and-wait"
  | "wait-quiet"
  | "stop";

function transitionMetadataWait(
  state: MetadataWaitState,
  event: MetadataWaitEvent,
): { readonly action: MetadataWaitAction; readonly next: MetadataWaitState } {
  if (event === "verified" || event === "inactive") {
    return { action: "stop", next: { status: "done" } };
  }
  if (event === "busy") {
    return {
      action: "wait-active",
      next:
        state.status === "awaiting-sync"
          ? { status: "awaiting-sync" }
          : { status: "nudged" },
    };
  }
  switch (state.status) {
    case "awaiting-sync":
      return { action: "nudge-and-wait", next: { status: "nudged" } };
    case "nudged":
      return { action: "wait-quiet", next: { status: "quiet-once" } };
    case "quiet-once":
    case "done":
      return { action: "stop", next: { status: "done" } };
  }
}

async function sampleMetadataWaitEvent(
  client: EngineClient,
  organizationId: string,
  metadataSlot: string,
): Promise<MetadataWaitEvent> {
  const status = await readActiveSyncStatus(client);
  if (!status) {
    return "inactive";
  }
  const rootState = await inspectOrgMetadataRoot(
    client,
    organizationId,
    metadataSlot,
  );
  if (rootState === "verified") {
    return "verified";
  }
  return isMetadataDiscoveryQuiet(status) ? "quiet" : "busy";
}

/**
 * Ensures this device has finished verifying the organization's metadata root
 * container (which establishes founder trust via verified container/root-founder
 * sync rather than trusting unverified directory listings) before reading the
 * organization policy history.
 */
async function ensureOrganizationMetadataVerified(input: {
  readonly client: EngineClient;
  readonly online: boolean;
  readonly organizationId: string;
}): Promise<void> {
  const { client, online, organizationId } = input;
  if (!online) return;
  if (!(await readActiveSyncStatus(client))) return;

  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId,
  });
  let rootState = await inspectOrgMetadataRoot(
    client,
    organizationId,
    metadataSlot,
  );
  if (rootState === "verified") return;

  if (rootState === "missing") {
    await runEngineRefreshRootLane(client, {
      organizationId,
      timeoutMs: ORG_METADATA_SYNC_TIMEOUT_MS,
    }).catch(() => false);
    rootState = await inspectOrgMetadataRoot(
      client,
      organizationId,
      metadataSlot,
    );
    if (rootState !== "claimed") return;
  }

  const deadline = Date.now() + ORG_METADATA_SYNC_TIMEOUT_MS;
  let state: MetadataWaitState = { status: "awaiting-sync" };
  while (state.status !== "done" && Date.now() < deadline) {
    const event = await sampleMetadataWaitEvent(
      client,
      organizationId,
      metadataSlot,
    );
    const { action, next } = transitionMetadataWait(state, event);
    state = next;
    const remainingMs = Math.max(0, deadline - Date.now());
    switch (action) {
      case "stop":
        return;
      case "wait-active":
        await waitForStatusOrDelay(
          client,
          Math.min(ORG_METADATA_ACTIVE_POLL_MS, remainingMs),
        );
        break;
      case "nudge-and-wait":
        await client
          .dispatch({ method: "syncNow", resetBackoff: true })
          .catch(() => null);
        await waitForStatusOrDelay(
          client,
          Math.min(ORG_METADATA_QUIET_POLL_MS, remainingMs),
        );
        break;
      case "wait-quiet":
        await new Promise<void>((resolve) =>
          setTimeout(
            resolve,
            Math.min(ORG_METADATA_QUIET_POLL_MS, remainingMs),
          ),
        );
        break;
    }
  }
}

export interface EngineLeaveMembersHead {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly principalId: string;
  readonly stateHash: string;
  readonly version: number;
}

function resolveDirectMembersHead(
  readModel: EngineOrgReadModelResult | null,
): EngineLeaveMembersHead | null {
  const memberGroupId = readModel?.state?.memberGroupId ?? null;
  const memberGroup = readModel?.groups.find(
    (group) => group.groupId === memberGroupId,
  );
  const directStateHash =
    memberGroup?.stateHash ?? readModel?.state?.memberGroupStateHash ?? null;
  const directKeyFingerprint =
    memberGroup?.keyFingerprint ??
    readModel?.state?.organizationKeyFingerprint ??
    null;
  if (
    !memberGroupId ||
    !directStateHash ||
    !directKeyFingerprint ||
    memberGroup?.stateVersion === null ||
    memberGroup?.stateVersion === undefined ||
    memberGroup?.keyEpoch === null ||
    memberGroup?.keyEpoch === undefined
  ) {
    return null;
  }
  return {
    keyEpoch: memberGroup.keyEpoch,
    keyFingerprint: directKeyFingerprint,
    principalId: memberGroupId,
    stateHash: directStateHash,
    version: memberGroup.stateVersion,
  };
}

async function collectMembersHeadSigners(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly signer: EngineOrgSigner;
  readonly tearleads: Tearleads;
  readonly userId: string;
}) {
  const { apiBaseUrl, client, tearleads, userId } = input;
  const runtime = tearleads.runtime.input();
  const signingKeyPair =
    runtime.crypto.signingKeyPair ?? tearleads.identity.signingKeyPair;
  const signingFingerprint =
    runtime.crypto.signingFingerprint ??
    tearleads.identity.signingFingerprint ??
    "";

  return collectEnginePolicySigners({
    apiBaseUrl,
    callerDeviceSigner: callerDeviceSignerOf(input.signer, userId),
    callerRootSigner: {
      signingKeyFingerprint: signingFingerprint,
      signingPublicKeyBase64: signingKeyPair
        ? bytesToBase64(signingKeyPair.signingPublicKey)
        : null,
      userId,
    },
    client,
  });
}

/**
 * Resolves the verified reserved Members group head for a leave request.
 * Prefers a complete local read-model group entry when present, and falls back
 * to verifying the organization policy authority descriptor (matching the
 * reserved Members group exclusion from `/read-model`'s `groups` lane).
 */
export async function resolveEngineOrganizationMembersHead(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult | null;
  readonly signer: EngineOrgSigner;
  readonly tearleads: Tearleads;
  readonly userId: string;
}): Promise<EngineLeaveMembersHead | null> {
  const {
    apiBaseUrl,
    client,
    organizationId,
    readModel,
    signer,
    tearleads,
    userId,
  } = input;
  const direct = resolveDirectMembersHead(readModel);
  if (direct) {
    return direct;
  }

  await ensureOrganizationMetadataVerified({
    client,
    online: tearleads.network.online,
    organizationId,
  });

  const signers = await collectMembersHeadSigners({
    apiBaseUrl,
    client,
    signer,
    tearleads,
    userId,
  });
  const orgHistory = await loadEnginePrincipalPolicyHistory({
    client,
    organizationId,
    pinnedStateHash: readModel?.state?.organizationStateHash ?? undefined,
    principalId: organizationId,
    principalType: "organization",
    signers,
  });
  const descriptor = parseEngineOrgAuthorityDescriptor(
    orgHistory.bundle.currentPayload.ciphertext,
  );
  if (descriptor.organizationId !== organizationId) {
    return null;
  }
  const head = descriptor.groupHeads.find(
    (entry) => entry.principalId === descriptor.memberGroupId,
  );
  if (!head) {
    return null;
  }
  return {
    keyEpoch: head.keyEpoch,
    keyFingerprint: head.keyFingerprint,
    principalId: head.principalId,
    stateHash: head.stateHash,
    version: head.version,
  };
}
