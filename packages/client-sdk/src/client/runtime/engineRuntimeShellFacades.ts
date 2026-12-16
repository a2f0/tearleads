import type { ApiClient } from "@tearleads/api-client";
import { bytesToBase64 } from "@tearleads/encoding";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import { createIdentityLink } from "../../data/trustedUserIdentity/identityLink";
import { validateLocalUserIdentity } from "../../data/trustedUserIdentity/validation";
import type { ContainerContentsStoreRuntime } from "../../stores/container-contents";
import type { DocumentsRuntime } from "../../stores/documents";
import { subscribeToPersistedDocuments } from "../../stores/documents/registry";
import { BlobAttachmentService } from "../../workflows/blobs/blobAttachmentService";
import type { ContainerContentsOrganizationHost } from "../../workflows/container-contents";
import { loadContainerInfo } from "../../workflows/container-contents/info/containerInfo";
import {
  createFallbackLocalDocumentInfo,
  loadRemoteDocumentInfo,
} from "../../workflows/container-contents/info/documentInfoRemote";
import { PrincipalPolicyService } from "../../workflows/principals/principalPolicyService";
import type { ContainerContents } from "../containerContents";
import type { DeviceFirstContainerContents } from "../deviceFirst";
import type { Documents } from "../documents";
import type { Identity } from "../identity";
import type { UserIdentities } from "../identity/userIdentities";
import type { OrganizationMemberships, Organizations } from "../organizations";
import type { UserDevices } from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import {
  createIdleContainerDocumentLinks,
  createIdleContainerDocumentQueries,
  createIdleDocumentStore,
} from "./engineRuntimeShellIdleHandles";
import type { WorkflowRuntimeInput } from "./workflowRuntime";

const NOOP = (): void => undefined;
const NOOP_UNSUBSCRIBE = (): (() => void) => NOOP;
const RESOLVE_NULL = async (): Promise<null> => null;
const RESOLVE_EMPTY_ARRAY = async <T>(): Promise<T[]> => [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const EMPTY_BLOB_INFO = async () => ({ rows: [], totalCount: 0 });
const EMPTY_CALENDAR_SOURCES = async () => ({
  sources: [],
  unhydratedDocumentCount: 0,
});
const EMPTY_CALENDAR_ITEMS = async () => ({
  items: [],
  unhydratedDocumentCount: 0,
});
const EMPTY_CALENDAR_SEARCH = async () => ({
  items: [],
  totalCount: 0,
  unhydratedDocumentCount: 0,
});
const EMPTY_DOCUMENT_SEARCH = async () => ({
  rows: [],
  totalCount: 0,
  unhydratedDocumentCount: 0,
});

function retiredLegacyMessage(facade: string, method: string): string {
  return `Legacy Tearleads.${facade}.${method}() is unavailable in rust-engine mode; dispatch via EngineClient instead.`;
}

function retiredLegacyMethod(facade: string, method: string): () => never {
  return () => {
    throw new Error(retiredLegacyMessage(facade, method));
  };
}

function retiredLegacyAsyncMethod(
  facade: string,
  method: string,
): () => Promise<never> {
  return () => Promise.reject(new Error(retiredLegacyMessage(facade, method)));
}

/** Plain-object `UserDevices` facade whose own methods fail closed cleanly. */
export function createRetiredDevicesFacade(): UserDevices {
  const m = (name: string) => retiredLegacyAsyncMethod("devices", name);
  return {
    approvePairing: m("approvePairing"),
    cancelPairing: m("cancelPairing"),
    finishPairing: m("finishPairing"),
    inspectPairing: m("inspectPairing"),
    list: m("list"),
    pollPairing: m("pollPairing"),
    recoverWithSeedPhrase: m("recoverWithSeedPhrase"),
    remove: m("remove"),
    rename: m("rename"),
    startPairing: m("startPairing"),
    updateDescriptor: m("updateDescriptor"),
  };
}

function createRetiredOrganizationMemberships(): OrganizationMemberships {
  const m = (name: string) =>
    retiredLegacyAsyncMethod("organizations.memberships", name);
  return {
    appliedRevision: () => undefined,
    loadPausedOrganizationIds: async () => EMPTY_STRING_SET,
    refresh: RESOLVE_NULL,
    setLeaveRequested: m("setLeaveRequested"),
    setSyncPaused: m("setSyncPaused"),
    subscribeToMemberships: NOOP_UNSUBSCRIBE,
    subscribeToSyncPauses: NOOP_UNSUBSCRIBE,
  };
}

function createRetiredOrganizationBillingMethods() {
  const m = (name: string) => retiredLegacyAsyncMethod("organizations", name);
  return {
    cancelStripeSubscription: m("cancelStripeSubscription"),
    changeStripePlan: m("changeStripePlan"),
    checkNativePurchaseEligibility: m("checkNativePurchaseEligibility"),
    claimNativeSubscription: m("claimNativeSubscription"),
    createStripeCheckout: m("createStripeCheckout"),
    createStripeCheckoutSession: m("createStripeCheckoutSession"),
    loadBilling: m("loadBilling"),
    loadBillingForOrganization: m("loadBillingForOrganization"),
    loadBillingHistory: m("loadBillingHistory"),
    loadBillingManagementUrl: m("loadBillingManagementUrl"),
    loadStripeCheckoutOptions: m("loadStripeCheckoutOptions"),
    startTrial: m("startTrial"),
  };
}

/**
 * Plain-object `Organizations` facade: idle read methods return empty results
 * while `EngineProvider` is opening/closed, and retired legacy methods are own
 * properties so spies and callers observe fail-closed behavior cleanly.
 */
export function createRetiredOrganizationsFacade(): Organizations {
  const m = (name: string) => retiredLegacyAsyncMethod("organizations", name);
  return {
    ...createRetiredOrganizationBillingMethods(),
    abandonPendingPolicyMutation: m("abandonPendingPolicyMutation"),
    addUserToGroup: m("addUserToGroup"),
    createGroup: m("createGroup"),
    deleteGroup: m("deleteGroup"),
    discardUnreadablePolicyMutation: m("discardUnreadablePolicyMutation"),
    listLocalOrganizations: RESOLVE_EMPTY_ARRAY,
    listPendingBlobDeletions: m("listPendingBlobDeletions"),
    loadAppliedReadModelCursor: RESOLVE_NULL,
    loadDataUsage: m("loadDataUsage"),
    loadDeviceDataUsage: RESOLVE_NULL,
    loadDirectoryAndGroups: m("loadDirectoryAndGroups"),
    loadDirectoryAndGroupsAfterMutation: m(
      "loadDirectoryAndGroupsAfterMutation",
    ),
    loadGrants: RESOLVE_NULL,
    loadGroupContainers: RESOLVE_NULL,
    loadGroupMembers: RESOLVE_NULL,
    loadGroupPresentationDetails: m("loadGroupPresentationDetails"),
    loadLocalDataUsage: RESOLVE_NULL,
    loadLocalDirectoryAndGroups: RESOLVE_NULL,
    loadPolicyHistory: m("loadPolicyHistory"),
    loadUserDetail: RESOLVE_NULL,
    memberships: createRetiredOrganizationMemberships(),
    readPendingPolicyMutation: RESOLVE_NULL,
    removeUserFromGroup: m("removeUserFromGroup"),
    retryPendingPolicyMutation: m("retryPendingPolicyMutation"),
    revokeGrant: m("revokeGrant"),
    setRosterTwoFactorRequired: m("setRosterTwoFactorRequired"),
    updateProfile: m("updateProfile"),
    updateRosterEntry: m("updateRosterEntry"),
  };
}

export function createShellInternalRuntimeBuilders(input: {
  readonly apiClient: ApiClient;
  readonly buildWorkflowRuntimeInput: (
    containerId?: string | null | undefined,
  ) => WorkflowRuntimeInput;
  readonly reportSecurityIncident: SecurityIncidentReporter;
}): {
  readonly containerRuntime: () => ContainerContentsStoreRuntime;
  readonly documentsRuntime: (
    containerId?: string | null | undefined,
  ) => DocumentsRuntime;
} {
  const { apiClient, buildWorkflowRuntimeInput, reportSecurityIncident } =
    input;
  const resolveTrustedUserIdentity = () => Promise.resolve(null);
  const organizations: ContainerContentsOrganizationHost = {
    committedReadModel: retiredLegacyMethod(
      "containerContents.organizations",
      "committedReadModel",
    ),
    createCurrentGroupPolicyReader: () => undefined,
    createCurrentGroupShare: () => undefined,
    groupMetadataNameReader: retiredLegacyMethod(
      "containerContents.organizations",
      "groupMetadataNameReader",
    ),
    verifyGroupMetadataAuthority: retiredLegacyMethod(
      "containerContents.organizations",
      "verifyGroupMetadataAuthority",
    ),
    withMetadataRootReload: retiredLegacyMethod(
      "containerContents.organizations",
      "withMetadataRootReload",
    ),
  };

  const buildShared = (containerId?: string | null | undefined) => {
    const base = buildWorkflowRuntimeInput(containerId);
    const util = { ...base.util, reportSecurityIncident };
    const principalPolicies = new PrincipalPolicyService({
      apiClient,
      infra: base.infra,
      resolveTrustedUserIdentity,
      state: base.state,
      util,
    });
    return { base, principalPolicies, util };
  };

  const documentsRuntime = (
    containerId?: string | null | undefined,
  ): DocumentsRuntime => {
    const { base, principalPolicies, util } = buildShared(containerId);
    return {
      ...base,
      apiClient,
      blobAttachments: new BlobAttachmentService({
        api: apiClient,
        encapsulationSecretKey:
          base.crypto.encapsulationKeyPair?.secretKey ?? null,
        execSql: base.infra.execSql,
        log: util.log,
        reportSecurityIncident,
      }),
      deleteDocumentPlacements: retiredLegacyMethod(
        "documents",
        "deleteDocumentPlacements",
      ),
      principalPolicies,
      resolveTrustedUserIdentity,
      util,
    };
  };

  const containerRuntime = (): ContainerContentsStoreRuntime => {
    const { base, principalPolicies, util } = buildShared();
    return {
      ...base,
      adoptRootContainer: retiredLegacyMethod(
        "containerContents",
        "adoptRootContainer",
      ),
      apiClient,
      organizations,
      principalPolicies,
      requireVerifiedRecipient: retiredLegacyMethod(
        "containerContents",
        "requireVerifiedRecipient",
      ),
      resolveTrustedUserIdentity,
      util,
    };
  };

  return { containerRuntime, documentsRuntime };
}

export function createShellDocuments(input: {
  readonly documentsRuntime: (
    containerId?: string | null | undefined,
  ) => DocumentsRuntime;
  readonly getDomainScope: () => Parameters<
    typeof subscribeToPersistedDocuments
  >[0];
}): Documents {
  return {
    createSeeded: retiredLegacyAsyncMethod("documents", "createSeeded"),
    delete: retiredLegacyAsyncMethod("documents", "delete"),
    findLocalIdByDocumentId: RESOLVE_NULL,
    list: RESOLVE_NULL,
    open: (openInput) => createIdleDocumentStore(openInput),
    openHistory: retiredLegacyAsyncMethod("documents", "openHistory"),
    readFoundingUpdate: retiredLegacyAsyncMethod(
      "documents",
      "readFoundingUpdate",
    ),
    retryDownload: retiredLegacyAsyncMethod("documents", "retryDownload"),
    subscribe: (listener) =>
      subscribeToPersistedDocuments(input.getDomainScope(), listener),
    verifyHistory: retiredLegacyAsyncMethod("documents", "verifyHistory"),
    workflowRuntime: (containerId) => input.documentsRuntime(containerId),
  };
}

async function loadShellDocumentAttributionRanges(
  apiClient: ApiClient,
  query: Parameters<ContainerContents["loadDocumentAttributionRanges"]>[0],
) {
  const page = await apiClient.listDocumentEditAttributionRanges(
    query.documentId,
    {
      cursor: query.cursor,
      expectedRevision: query.expectedRevision,
      limit: query.limit,
    },
  );
  if (!page) {
    throw new Error(
      `Edit attribution ranges were unavailable for document ${query.documentId}.`,
    );
  }
  if (page.documentId !== query.documentId) {
    throw new Error(
      `Edit attribution ranges belonged to document ${page.documentId}, not ${query.documentId}.`,
    );
  }
  return { ...page, voidUpdateIds: [] };
}

function loadShellContainerInfo(
  apiClient: ApiClient,
  infoInput: Parameters<ContainerContents["loadContainerInfo"]>[0],
) {
  if (infoInput.remoteInfoMode !== "never") {
    apiClient.evictContainerWriterProjection(infoInput.containerId);
  }
  return loadContainerInfo({
    apiClient,
    containerId: infoInput.containerId,
    execSql: null,
    loadOrganizationGroups:
      infoInput.loadOrganizationGroups ?? (async () => []),
    ...(infoInput.localContainerInfo
      ? { localContainerInfo: infoInput.localContainerInfo }
      : {}),
    parentId: infoInput.parentId ?? null,
    remoteInfoMode: infoInput.remoteInfoMode,
  });
}

export function createShellContainerContents(input: {
  readonly apiClient: ApiClient;
  readonly containerRuntime: () => ContainerContentsStoreRuntime;
  readonly documentsRuntime: (
    containerId?: string | null | undefined,
  ) => DocumentsRuntime;
  readonly idleDeviceFirst: DeviceFirstContainerContents;
  readonly reportSecurityIncident: SecurityIncidentReporter;
}): ContainerContents {
  const {
    apiClient,
    containerRuntime,
    documentsRuntime,
    idleDeviceFirst,
    reportSecurityIncident,
  } = input;
  const idleDocumentQueries = createIdleContainerDocumentQueries();
  return {
    discoverContainerDocuments: retiredLegacyAsyncMethod(
      "containerContents",
      "discoverContainerDocuments",
    ),
    documentLinks: () =>
      createIdleContainerDocumentLinks(containerRuntime(), (containerId) =>
        documentsRuntime(containerId),
      ),
    documentQueries: () => idleDocumentQueries,
    ensureDocumentCalendarIndex: retiredLegacyAsyncMethod(
      "containerContents",
      "ensureDocumentCalendarIndex",
    ),
    ensureDocumentSearchIndex: retiredLegacyAsyncMethod(
      "containerContents",
      "ensureDocumentSearchIndex",
    ),
    listBlobInfo: EMPTY_BLOB_INFO,
    listCalendarSources: EMPTY_CALENDAR_SOURCES,
    loadContainerInfo: (infoInput) =>
      loadShellContainerInfo(apiClient, infoInput),
    loadDocumentAttributionRanges: (query) =>
      loadShellDocumentAttributionRanges(apiClient, query),
    loadDocumentEditAttribution: (documentId) =>
      apiClient.getDocumentEditAttribution(documentId),
    loadDocumentInfo: (infoInput) => {
      const resolved =
        infoInput.localDocumentInfo ??
        createFallbackLocalDocumentInfo(infoInput.localId);
      return loadRemoteDocumentInfo({
        apiClient,
        attachments: resolved.attachments,
        attributionRequestKey: infoInput.attributionRequestKey,
        local: resolved.local,
        localId: infoInput.localId,
        remoteInfoMode: infoInput.remoteInfoMode,
        reportSecurityIncident,
      });
    },
    openTree: () => idleDeviceFirst.containerStore,
    pullDocumentContent: NOOP,
    queryCalendarItems: EMPTY_CALENDAR_ITEMS,
    searchCalendarItems: EMPTY_CALENDAR_SEARCH,
    searchDocuments: EMPTY_DOCUMENT_SEARCH,
    workflowRuntime: () => containerRuntime(),
  };
}

export function createShellUserIdentities(input: {
  readonly identity: Identity;
  readonly identityTrustDomain: string | null;
  readonly session: Session;
}): UserIdentities {
  const { identity, identityTrustDomain, session } = input;
  const validateOwnIdentity = async () => {
    if (!identityTrustDomain) {
      throw new Error("Trusted user identity trust domain is not configured.");
    }
    const userId = session.userId;
    const encapsulationPublicKey =
      identity.encapsulationKeyPair?.publicKey ??
      identity.rootIdentity?.encapsulationPublicKey ??
      null;
    const signingPublicKey =
      identity.signingKeyPair?.signingPublicKey ??
      identity.rootIdentity?.signingPublicKey ??
      null;
    if (!userId || !encapsulationPublicKey || !signingPublicKey) {
      return null;
    }
    return validateLocalUserIdentity({
      candidate: { encapsulationPublicKey, signingPublicKey },
      identityTrustDomain,
      userId,
    });
  };
  return {
    async createLink(appUrl) {
      const validated = await validateOwnIdentity();
      if (!validated) {
        throw new Error("Sign in before sharing your identity link.");
      }
      return createIdentityLink(validated, appUrl);
    },
    async createLinkFor(userId, appUrl) {
      if (userId !== session.userId) return null;
      const validated = await validateOwnIdentity();
      return validated ? createIdentityLink(validated, appUrl) : null;
    },
    async resolveVerified(userId) {
      if (userId !== session.userId) return null;
      const validated = await validateOwnIdentity();
      if (!validated) return null;
      return {
        encapsulationKeyFingerprint: validated.encapsulationKeyFingerprint,
        encapsulationPublicKey: bytesToBase64(validated.encapsulationPublicKey),
        signingKeyFingerprint: validated.signingKeyFingerprint,
        signingPublicKey: bytesToBase64(validated.signingPublicKey),
        userId: validated.userId,
      };
    },
    verifyLink: retiredLegacyAsyncMethod("userIdentities", "verifyLink"),
  };
}
