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
import type { Session } from "../session/sessionTypes";
import {
  createIdleContainerDocumentLinks,
  createIdleContainerDocumentQueries,
  createIdleDocumentStore,
} from "./engineRuntimeShellIdleHandles";

const NOOP = (): void => undefined;
const NOOP_UNSUBSCRIBE = (): (() => void) => NOOP;
const RESOLVE_NULL = async (): Promise<null> => null;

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
