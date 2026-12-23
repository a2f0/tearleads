import {
  ApiClient,
  type ApiNetworkFailureDetails,
  ApiRequestMetrics,
  createApiReachabilityProbe,
  openServerEventsSocket,
} from "@tearleads/api-client";
import { normalizeUserDeviceDescriptor } from "@tearleads/crypto";
import { resolveDocumentProjectorRegistry } from "../../data/documents/documentKindRegistry";
import {
  createDomainScope,
  type DomainScope,
} from "../../data/shared/domainScope";
import { createListenerSet } from "../../data/shared/listenerSet";
import { unavailableExecSql } from "../../data/sqlite/sqlExec";
import { resolveIdentityTrustDomain } from "../../data/trustedUserIdentity/trustDomain";
import type { Tearleads } from "../../Tearleads";
import type { TearleadsOptions } from "../../TearleadsOptions";
import type {
  WorkflowRuntimeAuthInput,
  WorkflowRuntimeCryptoInput,
  WorkflowRuntimeInfraInput,
  WorkflowRuntimeStateInput,
} from "../../workflows/shared/runtimeInput";
import type {
  Runtime,
  WorkflowRuntimeInput,
} from "../../workflows/shared/shellRuntimeTypes";
import { Blobs, Thumbnails } from "../blobs";
import type { DeviceFirst } from "../deviceFirst";
import { logErrorToConsole } from "../host/logger";
import { createIdentity, type Identity } from "../identity";
import { createRoot } from "../root";
import { createSecurityIncidentService } from "../securityIncidents";
import {
  EngineShellSession,
  type EngineShellSessionRenewer,
} from "../session/engineShellSession";
import { sessionLifetime } from "../session/sessionLifetime";
import { acknowledgedSessionRoot } from "../session/sessionRootAuthority";
import { createTwoFactor } from "../twoFactor";
import { ApiVersion } from "./apiVersion";
import { Database } from "./database";
import type { EngineShellDocumentFinalVoidUpdateIdsLoader } from "./engineRuntimeShellAttribution";
import {
  createRetiredDevicesFacade,
  createRetiredOrganizationsFacade,
  createShellContainerContents,
  createShellDocuments,
  createShellInternalRuntimeBuilders,
  createShellUserIdentities,
} from "./engineRuntimeShellFacades";
import { createIdleDeviceFirstContainerContents } from "./engineRuntimeShellIdleHandles";
import { Events } from "./events";
import { Network } from "./network";
import { reuseIfShallowEqual } from "./runtimeInputReuse";
import { createRuntimeSubscription } from "./runtimeSubscription";
import { SyncBillingGate } from "./syncBillingGate";

export interface EngineRuntimeShellOptions extends TearleadsOptions {
  /**
   * Host-provided reader returning final void update IDs recorded by the active
   * verdict judge for one remote document so attribution endpoints exclude
   * locally rejected updates.
   */
  readonly loadDocumentFinalVoidUpdateIds?:
    | EngineShellDocumentFinalVoidUpdateIdsLoader
    | undefined;
  /**
   * Host-provided 401 session renewer (for example, Rust `EngineClient`
   * re-authentication). Returning `{ status: "renewed", context }` installs a
   * replacement bearer token for the same user without rotating the session
   * scope; returning `{ status: "refused" }` or `null` fails closed and clears
   * authentication.
   */
  readonly onSessionExpired?: EngineShellSessionRenewer | undefined;
}

function createShellApiClient(input: {
  readonly apiBaseUrl: string;
  readonly apiNetworkFailures: ReturnType<
    typeof createListenerSet<[ApiNetworkFailureDetails]>
  >;
  readonly apiRequests: ApiRequestMetrics;
  readonly apiVersion: ApiVersion;
  readonly getSigningFingerprint: () => string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly network: Network;
  readonly options: TearleadsOptions;
  readonly syncBillingGate: SyncBillingGate;
}): ApiClient {
  const {
    apiBaseUrl,
    apiNetworkFailures,
    apiRequests,
    apiVersion,
    getSigningFingerprint,
    logError,
    network,
    options,
    syncBillingGate,
  } = input;
  const apiClient = new ApiClient(apiBaseUrl, {
    getIdentity: getSigningFingerprint,
    isOnline: () => network.authoritativeOnline,
    metrics: apiRequests,
    networkFailureProbe: options.probeApiNetworkFailures
      ? createApiReachabilityProbe()
      : null,
    requestSignal: options.requestSignal,
    streamingDownloads: options.streamingDownloads,
    verificationDeadline: options.verificationDeadline,
  });
  apiClient.setOnError((message) => logError(message));
  apiClient.setOnNetworkError(() => network.reportReachability(false));
  apiClient.setOnNetworkSuccess(() => network.reportReachability(true));
  apiClient.setOnApiVersion((version) => apiVersion.observe(version));
  apiClient.setOnNetworkFailure((error) =>
    apiNetworkFailures.notify(error.details),
  );
  apiClient.setOnPaymentRequired((organizationId) =>
    syncBillingGate.notifyPaymentRequired(organizationId),
  );
  return apiClient;
}

function createShellDomainScopeTracker(input: {
  readonly database: Database;
  readonly events: Events;
  readonly identity: Identity;
  readonly session: EngineShellSession;
}): () => DomainScope {
  const { database, events, identity, session } = input;
  let domainScopeValue: DomainScope = createDomainScope();
  const currentKey = (): string =>
    JSON.stringify([
      database.id,
      identity.signingFingerprint,
      sessionLifetime(session).epoch,
    ]);
  let domainScopeKey: string = currentKey();
  const syncDomainScope = (): DomainScope => {
    const nextKey = currentKey();
    if (domainScopeKey !== nextKey) {
      domainScopeKey = nextKey;
      domainScopeValue = createDomainScope();
    }
    return domainScopeValue;
  };
  const rotateDomainScope = (): void => {
    domainScopeKey = currentKey();
    domainScopeValue = createDomainScope();
    events.clear();
  };
  database.subscribe(syncDomainScope);
  identity.subscribe(syncDomainScope);
  sessionLifetime(session).onBoundary = rotateDomainScope;
  return syncDomainScope;
}

function createShellWorkflowRuntimeBuilder(input: {
  readonly blobs: Blobs;
  readonly database: Database;
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly events: Events;
  readonly identity: Identity;
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly network: Network;
  readonly peerScope: string | null;
  readonly session: EngineShellSession;
  readonly syncBillingGate: SyncBillingGate;
  readonly syncDomainScope: () => DomainScope;
  readonly thumbnails: Thumbnails;
}): (containerId?: string | null | undefined) => WorkflowRuntimeInput {
  let cachedAuth: WorkflowRuntimeAuthInput | undefined;
  let cachedCrypto: WorkflowRuntimeCryptoInput | undefined;
  let cachedInfra: WorkflowRuntimeInfraInput | undefined;
  let cachedState: WorkflowRuntimeStateInput | undefined;
  const runtimeUtil = {
    isRemoteSyncBlocked: (
      organizationId: string,
      direction: "pull" | "push" = "push",
    ) =>
      direction === "push" &&
      input.syncBillingGate.isBlockedForOrganization(organizationId),
    log: input.log,
    logError: input.logError,
  };
  return (containerId?: string | null | undefined): WorkflowRuntimeInput => {
    const identitySnapshot = input.identity.snapshot;
    const sessionSnapshot = input.session.snapshot;
    const eventsSnapshot = input.events.snapshot;
    const databaseSnapshot = input.database.snapshot;
    cachedAuth = reuseIfShallowEqual(cachedAuth, {
      defaultOrganizationId: sessionSnapshot.defaultOrganizationId,
      isAuthenticated: sessionSnapshot.isAuthenticated,
      isRoot: sessionSnapshot.isRoot,
      organizationId: sessionSnapshot.organizationId,
      rootContainerId: acknowledgedSessionRoot(
        sessionSnapshot,
        identitySnapshot.signingFingerprint,
      ),
      userId: sessionSnapshot.userId,
    });
    cachedCrypto = reuseIfShallowEqual(cachedCrypto, {
      encapsulationKeyPair: identitySnapshot.encapsulationKeyPair,
      signingFingerprint: identitySnapshot.signingFingerprint,
      signingKeyPair: identitySnapshot.signingKeyPair,
    });
    cachedInfra = reuseIfShallowEqual(cachedInfra, {
      blobStore: input.blobs.store,
      dbStatus: databaseSnapshot.status,
      documentProjectors: input.documentProjectors,
      execSql: databaseSnapshot.execSql ?? unavailableExecSql,
      thumbnails: input.thumbnails.runtimeFor(input.blobs.store),
    });
    const nextState: WorkflowRuntimeStateInput = {
      containerId:
        containerId === undefined ? sessionSnapshot.containerId : containerId,
      documentContainerId:
        containerId === undefined
          ? input.session.documentContainerId
          : containerId,
      domainScope: input.syncDomainScope(),
      events: eventsSnapshot.events,
      online: input.network.online && input.session.syncEnabled,
      peerScope: input.peerScope,
      serverEventsConnected: eventsSnapshot.connected,
      serverEventsConnectionGeneration: input.events.connectionGeneration,
      serverEventsPendingConnectAttempt: input.events.pendingConnectAttempt,
    };
    let state = nextState;
    if (containerId === undefined) {
      cachedState = reuseIfShallowEqual(cachedState, nextState);
      state = cachedState;
    }
    return {
      auth: cachedAuth,
      crypto: cachedCrypto,
      infra: cachedInfra,
      state,
      util: runtimeUtil,
    };
  };
}

function createShellSession(input: {
  readonly apiClient: ApiClient;
  readonly identity: Identity;
  readonly options: EngineRuntimeShellOptions;
}): EngineShellSession {
  const session = new EngineShellSession({
    api: input.apiClient,
    identity: input.identity,
    onSessionExpired: input.options.onSessionExpired,
  });
  if (input.options.automaticSessionRenewal !== false) {
    input.apiClient.setOnSessionExpired(session.renewExpired);
  }
  return session;
}

function createShellCoreServices(options: EngineRuntimeShellOptions) {
  const apiBaseUrl = options.apiBaseUrl ?? "";
  const apiVersion = new ApiVersion();
  const apiNetworkFailures = createListenerSet<[ApiNetworkFailureDetails]>();
  const apiRequests = options.apiRequestMetrics ?? new ApiRequestMetrics();
  const blobs = new Blobs(options.blobStore, options.blobStoreFactory);
  const thumbnails = Thumbnails.fromOptions(options);
  const database = new Database(options.database);
  const documentProjectors = resolveDocumentProjectorRegistry(
    options.documentProjectors,
  );
  const log = (message: string): void => options.logger?.log?.(message);
  const logError = (message: string | Error, cause?: unknown): void =>
    (options.logger?.logError ?? logErrorToConsole)(message, cause);
  const network = new Network(options.online);
  const syncBillingGate = new SyncBillingGate();
  const identityTrustDomain = resolveIdentityTrustDomain({
    apiBaseUrl,
    identityTrustDomain: options.identityTrustDomain,
  });
  const security = createSecurityIncidentService({
    database,
    logError,
    onIncident: options.onSecurityIncident,
    trustDomain: identityTrustDomain,
  });
  let identityRef: Identity | null = null;
  const apiClient = createShellApiClient({
    apiBaseUrl,
    apiNetworkFailures,
    apiRequests,
    apiVersion,
    getSigningFingerprint: () => identityRef?.signingFingerprint ?? null,
    logError,
    network,
    options,
    syncBillingGate,
  });
  const events = new Events(options.events, () =>
    apiClient.clearWriterProjectionCaches(),
  );
  const identity = createIdentity(options.identity, blobs, log);
  identityRef = identity;
  const session = createShellSession({ apiClient, identity, options });
  const syncDomainScope = createShellDomainScopeTracker({
    database,
    events,
    identity,
    session,
  });
  const subscription = createRuntimeSubscription({
    database,
    events,
    identity,
    network,
    session,
    syncBillingGate,
  });
  return {
    apiClient,
    apiNetworkFailures,
    apiRequests,
    apiVersion,
    blobs,
    database,
    documentProjectors,
    events,
    identity,
    identityTrustDomain,
    loadDocumentFinalVoidUpdateIds: options.loadDocumentFinalVoidUpdateIds,
    log,
    logError,
    network,
    peerScope: options.peerScope ?? null,
    security,
    session,
    subscription,
    syncBillingGate,
    syncDomainScope,
    thumbnails,
  };
}

function createShellFacades(core: ReturnType<typeof createShellCoreServices>) {
  const buildWorkflowRuntimeInput = createShellWorkflowRuntimeBuilder(core);
  const runtime: Runtime = {
    input: buildWorkflowRuntimeInput,
    subscribe: core.subscription.subscribe,
    get version() {
      return core.subscription.version;
    },
  };
  const { containerRuntime, documentsRuntime } =
    createShellInternalRuntimeBuilders({
      apiClient: core.apiClient,
      buildWorkflowRuntimeInput,
      reportSecurityIncident: core.security.report,
    });
  const idleDeviceFirst = createIdleDeviceFirstContainerContents();
  const deviceFirst: DeviceFirst = {
    dispose: () => undefined,
    open: () => idleDeviceFirst,
  };
  return {
    containerContents: createShellContainerContents({
      apiClient: core.apiClient,
      containerRuntime,
      documentsRuntime,
      idleDeviceFirst,
      loadDocumentFinalVoidUpdateIds: core.loadDocumentFinalVoidUpdateIds,
      reportSecurityIncident: core.security.report,
    }),
    deviceFirst,
    devices: createRetiredDevicesFacade(),
    documents: createShellDocuments({
      documentsRuntime,
      getDomainScope: core.syncDomainScope,
    }),
    organizations: createRetiredOrganizationsFacade(),
    root: createRoot({
      authToken: () => core.session.authToken,
      subscribe: (listener) => core.subscription.subscribe(listener),
      workflowInput: () => {
        const base = buildWorkflowRuntimeInput();
        return {
          apiClient: core.apiClient,
          auth: base.auth,
          crypto: base.crypto,
        };
      },
    }),
    runtime,
    twoFactor: createTwoFactor(core.apiClient, core.session, {
      identity: core.identity,
      onSessionVerified: () => {},
    }),
    userIdentities: createShellUserIdentities({
      identity: core.identity,
      identityTrustDomain: core.identityTrustDomain,
      session: core.session,
    }),
  };
}

/**
 * Constructs a thin, zero-Loro, zero-SQLite `Tearleads`-compatible runtime
 * shell for hosts running on the Rust `EngineClient` worker/native engine.
 */
export function createEngineRuntimeShell(
  options: EngineRuntimeShellOptions = {},
): Tearleads {
  const core = createShellCoreServices(options);
  const facades = createShellFacades(core);
  return {
    ...facades,
    apiRequests: core.apiRequests,
    apiVersion: core.apiVersion,
    blobs: core.blobs,
    database: core.database,
    async detectDeviceDescriptor() {
      // A sign-in goes on without a descriptor.
      try {
        const detected = await options.detectDeviceDescriptor?.();
        return detected ? normalizeUserDeviceDescriptor(detected) : null;
      } catch (error: unknown) {
        core.logError("Failed to detect what this device is", error);
        return null;
      }
    },
    dispose() {
      core.thumbnails.dispose();
      core.security.retireScope();
    },
    get domainScope(): DomainScope {
      return core.syncDomainScope();
    },
    events: core.events,
    identity: core.identity,
    log: core.log,
    logError: core.logError,
    network: core.network,
    openServerEventsSocket: (wsUrl: string, ticket: string) =>
      openServerEventsSocket(wsUrl, ticket),
    requestWebSocketTicket: () => core.apiClient.requestWebSocketTicket(),
    securityIncidents: core.security.incidents,
    session: core.session,
    subscribeApiNetworkFailures: (
      listener: (details: ApiNetworkFailureDetails) => void,
    ) => core.apiNetworkFailures.subscribe(listener),
    syncBillingGate: core.syncBillingGate,
    thumbnails: core.thumbnails,
  };
}
