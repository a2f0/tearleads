import type { ApiClient } from "@tearleads/api-client";
import { bytesToBase64 } from "@tearleads/encoding";
import type { DomainScope } from "../../data/shared/domainScope";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import { createIdentityLink } from "../../data/trustedUserIdentity/identityLink";
import { validateLocalUserIdentity } from "../../data/trustedUserIdentity/validation";
import type {
  ContainerContentsStoreRuntime,
  DocumentsRuntime,
  WorkflowRuntimeInput,
} from "../../workflows/shared/shellRuntimeTypes";
import type { ContainerContents } from "../containerContents";
import type { DeviceFirstContainerContents } from "../deviceFirst";
import type { Documents } from "../documents";
import type { Identity } from "../identity";
import type { UserIdentities } from "../identity/userIdentities";
import type { OrganizationMemberships, Organizations } from "../organizations";
import type { UserDevices } from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { TwoFactor } from "../twoFactor/twoFactorTypes";
import {
  createIdleContainerDocumentLinks,
  createIdleContainerDocumentQueries,
  createIdleDocumentStore,
} from "./engineRuntimeShellIdleHandles";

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

function shellMethodUnavailableMessage(facade: string, method: string): string {
  return `Tearleads.${facade}.${method}() is unavailable on the idle runtime shell; dispatch via EngineClient instead.`;
}

function shellMethodUnavailable(
  facade: string,
  method: string,
): () => Promise<never> {
  return () =>
    Promise.reject(new Error(shellMethodUnavailableMessage(facade, method)));
}

/** Plain-object `UserDevices` facade whose own methods fail closed cleanly. */
export function createRetiredDevicesFacade(): UserDevices {
  const m = (name: string) => shellMethodUnavailable("devices", name);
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

/** Plain-object `TwoFactor` facade whose own methods fail closed cleanly. */
export function createRetiredTwoFactorFacade(): TwoFactor {
  const m = (name: string) => shellMethodUnavailable("twoFactor", name);
  return {
    beginSetup: m("beginSetup"),
    disable: m("disable"),
    enable: m("enable"),
    regenerateRecoveryCodes: m("regenerateRecoveryCodes"),
    snapshot: null,
    status: m("status"),
    subscribe: NOOP_UNSUBSCRIBE,
  };
}

function createRetiredOrganizationMemberships(): OrganizationMemberships {
  const m = (name: string) =>
    shellMethodUnavailable("organizations.memberships", name);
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
  const m = (name: string) => shellMethodUnavailable("organizations", name);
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
 * while `EngineProvider` is opening/closed, and engine-only methods are own
 * properties so spies and callers observe fail-closed behavior cleanly.
 */
export function createRetiredOrganizationsFacade(): Organizations {
  const m = (name: string) => shellMethodUnavailable("organizations", name);
  return {
    ...createRetiredOrganizationBillingMethods(),
    abandonPendingPolicyMutation: m("abandonPendingPolicyMutation"),
    addUserToGroup: m("addUserToGroup"),
    createGroup: m("createGroup"),
    deleteGroup: m("deleteGroup"),
    discardUnreadablePolicyMutation: m("discardUnreadablePolicyMutation"),
    listLocalOrganizations: RESOLVE_EMPTY_ARRAY,
    listAccessiblePendingBlobDeletions: m("listAccessiblePendingBlobDeletions"),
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
    loadLocalPolicyHistory: RESOLVE_NULL,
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

  const buildShared = (containerId?: string | null | undefined) => {
    const base = buildWorkflowRuntimeInput(containerId);
    const util = { ...base.util, reportSecurityIncident };
    return { ...base, apiClient, util };
  };

  const documentsRuntime = (
    containerId?: string | null | undefined,
  ): DocumentsRuntime => buildShared(containerId);

  const containerRuntime = (): ContainerContentsStoreRuntime => buildShared();

  return { containerRuntime, documentsRuntime };
}

export function createShellDocuments(input: {
  readonly documentsRuntime: (
    containerId?: string | null | undefined,
  ) => DocumentsRuntime;
  readonly getDomainScope: () => DomainScope;
}): Documents {
  return {
    createSeeded: shellMethodUnavailable("documents", "createSeeded"),
    delete: shellMethodUnavailable("documents", "delete"),
    findLocalIdByDocumentId: RESOLVE_NULL,
    list: RESOLVE_NULL,
    open: (openInput) => createIdleDocumentStore(openInput),
    openHistory: shellMethodUnavailable("documents", "openHistory"),
    readFoundingUpdate: shellMethodUnavailable(
      "documents",
      "readFoundingUpdate",
    ),
    subscribe: NOOP_UNSUBSCRIBE,
    verifyHistory: shellMethodUnavailable("documents", "verifyHistory"),
    workflowRuntime: (containerId) => input.documentsRuntime(containerId),
  };
}

export function createShellContainerContents(input: {
  readonly containerRuntime: () => ContainerContentsStoreRuntime;
  readonly documentsRuntime: (
    containerId?: string | null | undefined,
  ) => DocumentsRuntime;
  readonly idleDeviceFirst: DeviceFirstContainerContents;
}): ContainerContents {
  const { containerRuntime, documentsRuntime, idleDeviceFirst } = input;
  const idleDocumentQueries = createIdleContainerDocumentQueries();
  return {
    discoverContainerDocuments: shellMethodUnavailable(
      "containerContents",
      "discoverContainerDocuments",
    ),
    documentLinks: () =>
      createIdleContainerDocumentLinks(containerRuntime(), (containerId) =>
        documentsRuntime(containerId),
      ),
    documentQueries: () => idleDocumentQueries,
    ensureDocumentCalendarIndex: shellMethodUnavailable(
      "containerContents",
      "ensureDocumentCalendarIndex",
    ),
    ensureDocumentSearchIndex: shellMethodUnavailable(
      "containerContents",
      "ensureDocumentSearchIndex",
    ),
    listBlobInfo: EMPTY_BLOB_INFO,
    listCalendarSources: EMPTY_CALENDAR_SOURCES,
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
    verifyLink: shellMethodUnavailable("userIdentities", "verifyLink"),
  };
}
