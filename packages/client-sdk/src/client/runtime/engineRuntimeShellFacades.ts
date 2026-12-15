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

function retiredLegacyMethod(facade: string, method: string): () => never {
  return () => {
    throw new Error(
      `Legacy Tearleads.${facade}.${method}() is unavailable in rust-engine mode; dispatch via EngineClient instead.`,
    );
  };
}

/** Plain-object `UserDevices` facade whose own methods fail closed cleanly. */
export function createRetiredDevicesFacade(): UserDevices {
  return {
    approvePairing: retiredLegacyMethod("devices", "approvePairing"),
    cancelPairing: retiredLegacyMethod("devices", "cancelPairing"),
    finishPairing: retiredLegacyMethod("devices", "finishPairing"),
    inspectPairing: retiredLegacyMethod("devices", "inspectPairing"),
    list: retiredLegacyMethod("devices", "list"),
    pollPairing: retiredLegacyMethod("devices", "pollPairing"),
    recoverWithSeedPhrase: retiredLegacyMethod(
      "devices",
      "recoverWithSeedPhrase",
    ),
    remove: retiredLegacyMethod("devices", "remove"),
    rename: retiredLegacyMethod("devices", "rename"),
    startPairing: retiredLegacyMethod("devices", "startPairing"),
    updateDescriptor: retiredLegacyMethod("devices", "updateDescriptor"),
  };
}

function createRetiredOrganizationMemberships(): OrganizationMemberships {
  return {
    appliedRevision: () => undefined,
    loadPausedOrganizationIds: async () => EMPTY_STRING_SET,
    refresh: retiredLegacyMethod("organizations.memberships", "refresh"),
    setLeaveRequested: retiredLegacyMethod(
      "organizations.memberships",
      "setLeaveRequested",
    ),
    setSyncPaused: retiredLegacyMethod(
      "organizations.memberships",
      "setSyncPaused",
    ),
    subscribeToMemberships: NOOP_UNSUBSCRIBE,
    subscribeToSyncPauses: NOOP_UNSUBSCRIBE,
  };
}

function createRetiredOrganizationBillingMethods() {
  return {
    cancelStripeSubscription: retiredLegacyMethod(
      "organizations",
      "cancelStripeSubscription",
    ),
    changeStripePlan: retiredLegacyMethod("organizations", "changeStripePlan"),
    checkNativePurchaseEligibility: retiredLegacyMethod(
      "organizations",
      "checkNativePurchaseEligibility",
    ),
    claimNativeSubscription: retiredLegacyMethod(
      "organizations",
      "claimNativeSubscription",
    ),
    createStripeCheckout: retiredLegacyMethod(
      "organizations",
      "createStripeCheckout",
    ),
    createStripeCheckoutSession: retiredLegacyMethod(
      "organizations",
      "createStripeCheckoutSession",
    ),
    loadBilling: retiredLegacyMethod("organizations", "loadBilling"),
    loadBillingForOrganization: retiredLegacyMethod(
      "organizations",
      "loadBillingForOrganization",
    ),
    loadBillingHistory: retiredLegacyMethod(
      "organizations",
      "loadBillingHistory",
    ),
    loadBillingManagementUrl: retiredLegacyMethod(
      "organizations",
      "loadBillingManagementUrl",
    ),
    loadStripeCheckoutOptions: retiredLegacyMethod(
      "organizations",
      "loadStripeCheckoutOptions",
    ),
    startTrial: retiredLegacyMethod("organizations", "startTrial"),
  };
}

/**
 * Plain-object `Organizations` facade: idle read methods return empty results
 * while `EngineProvider` is opening/closed, and retired legacy methods are own
 * properties so spies and callers observe fail-closed behavior cleanly.
 */
export function createRetiredOrganizationsFacade(): Organizations {
  return {
    ...createRetiredOrganizationBillingMethods(),
    abandonPendingPolicyMutation: retiredLegacyMethod(
      "organizations",
      "abandonPendingPolicyMutation",
    ),
    addUserToGroup: retiredLegacyMethod("organizations", "addUserToGroup"),
    createGroup: retiredLegacyMethod("organizations", "createGroup"),
    deleteGroup: retiredLegacyMethod("organizations", "deleteGroup"),
    discardUnreadablePolicyMutation: retiredLegacyMethod(
      "organizations",
      "discardUnreadablePolicyMutation",
    ),
    listLocalOrganizations: RESOLVE_EMPTY_ARRAY,
    listPendingBlobDeletions: retiredLegacyMethod(
      "organizations",
      "listPendingBlobDeletions",
    ),
    loadAppliedReadModelCursor: RESOLVE_NULL,
    loadDataUsage: retiredLegacyMethod("organizations", "loadDataUsage"),
    loadDeviceDataUsage: RESOLVE_NULL,
    loadDirectoryAndGroups: retiredLegacyMethod(
      "organizations",
      "loadDirectoryAndGroups",
    ),
    loadDirectoryAndGroupsAfterMutation: retiredLegacyMethod(
      "organizations",
      "loadDirectoryAndGroupsAfterMutation",
    ),
    loadGrants: RESOLVE_NULL,
    loadGroupContainers: RESOLVE_NULL,
    loadGroupMembers: RESOLVE_NULL,
    loadGroupPresentationDetails: retiredLegacyMethod(
      "organizations",
      "loadGroupPresentationDetails",
    ),
    loadLocalDataUsage: RESOLVE_NULL,
    loadLocalDirectoryAndGroups: RESOLVE_NULL,
    loadPolicyHistory: retiredLegacyMethod(
      "organizations",
      "loadPolicyHistory",
    ),
    loadUserDetail: RESOLVE_NULL,
    memberships: createRetiredOrganizationMemberships(),
    readPendingPolicyMutation: RESOLVE_NULL,
    removeUserFromGroup: retiredLegacyMethod(
      "organizations",
      "removeUserFromGroup",
    ),
    retryPendingPolicyMutation: retiredLegacyMethod(
      "organizations",
      "retryPendingPolicyMutation",
    ),
    revokeGrant: retiredLegacyMethod("organizations", "revokeGrant"),
    setRosterTwoFactorRequired: retiredLegacyMethod(
      "organizations",
      "setRosterTwoFactorRequired",
    ),
    updateProfile: retiredLegacyMethod("organizations", "updateProfile"),
    updateRosterEntry: retiredLegacyMethod(
      "organizations",
      "updateRosterEntry",
    ),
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
    createSeeded: retiredLegacyMethod("documents", "createSeeded"),
    delete: retiredLegacyMethod("documents", "delete"),
    findLocalIdByDocumentId: RESOLVE_NULL,
    list: RESOLVE_NULL,
    open: (openInput) => createIdleDocumentStore(openInput),
    openHistory: retiredLegacyMethod("documents", "openHistory"),
    readFoundingUpdate: retiredLegacyMethod("documents", "readFoundingUpdate"),
    retryDownload: retiredLegacyMethod("documents", "retryDownload"),
    subscribe: (listener) =>
      subscribeToPersistedDocuments(input.getDomainScope(), listener),
    verifyHistory: retiredLegacyMethod("documents", "verifyHistory"),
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
    discoverContainerDocuments: retiredLegacyMethod(
      "containerContents",
      "discoverContainerDocuments",
    ),
    documentLinks: () =>
      createIdleContainerDocumentLinks(containerRuntime(), (containerId) =>
        documentsRuntime(containerId),
      ),
    documentQueries: () => idleDocumentQueries,
    ensureDocumentCalendarIndex: retiredLegacyMethod(
      "containerContents",
      "ensureDocumentCalendarIndex",
    ),
    ensureDocumentSearchIndex: retiredLegacyMethod(
      "containerContents",
      "ensureDocumentSearchIndex",
    ),
    listBlobInfo: retiredLegacyMethod("containerContents", "listBlobInfo"),
    listCalendarSources: retiredLegacyMethod(
      "containerContents",
      "listCalendarSources",
    ),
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
    pullDocumentContent: retiredLegacyMethod(
      "containerContents",
      "pullDocumentContent",
    ),
    queryCalendarItems: retiredLegacyMethod(
      "containerContents",
      "queryCalendarItems",
    ),
    searchCalendarItems: retiredLegacyMethod(
      "containerContents",
      "searchCalendarItems",
    ),
    searchDocuments: retiredLegacyMethod(
      "containerContents",
      "searchDocuments",
    ),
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
    verifyLink: retiredLegacyMethod("userIdentities", "verifyLink"),
  };
}
