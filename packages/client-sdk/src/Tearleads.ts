import {
  ApiClient,
  type ApiNetworkFailureDetails,
  ApiRequestMetrics,
  createApiReachabilityProbe,
  openServerEventsSocket,
} from "@tearleads/api-client";
import { Blobs } from "./client/blobs";
import {
  type ContainerContents,
  createContainerContents,
} from "./client/containerContents";
import { createDeviceFirst, type DeviceFirst } from "./client/deviceFirst";
import { createDocuments, type Documents } from "./client/documents";
import { logErrorToConsole } from "./client/host/logger";
import type { Identity } from "./client/identity";
import {
  createUserIdentities,
  type UserIdentities,
} from "./client/identity/userIdentities";
import {
  createOrganizations,
  type Organizations,
} from "./client/organizations";
import { createRoot, type Root, rootRuntimeOf } from "./client/root";
import { ApiVersion } from "./client/runtime/apiVersion";
import { Database } from "./client/runtime/database";
import {
  createTearleadsDeviceSupport,
  createTearleadsIdentityFacade,
  startAutomaticIdentityProvisioning,
  type UserEncryptionKeyHydrator,
} from "./client/runtime/deviceKeyHydration";
import { Events } from "./client/runtime/events";
import { Network } from "./client/runtime/network";
import { SyncBillingGate } from "./client/runtime/syncBillingGate";
import {
  createRuntime,
  type InternalRuntime,
  type Runtime,
} from "./client/runtime/workflowRuntime";
import {
  createSecurityIncidentService,
  type SecurityIncidents,
} from "./client/securityIncidents";
import { createSession, sessionLifetime } from "./client/session";
import {
  createInstallDeviceHooks,
  InstallDeviceKeyHolder,
  type UserDevices,
} from "./client/session/installDevice";
import type { Session } from "./client/session/sessionTypes";
import { createTwoFactor, type TwoFactor } from "./client/twoFactor";
import {
  type DocumentProjectorRegistry,
  resolveDocumentProjectorRegistry,
} from "./data/documents/documentKinds";
import { heldDirectoryCitations } from "./data/persistence/principalPolicy/heldOrganizationDirectories";
import { createVerifiedManifestCitations } from "./data/persistence/verifiedManifestBundlePersistence";
import { createDomainScope, type DomainScope } from "./data/shared/domainScope";
import { createListenerSet } from "./data/shared/listenerSet";
import type { SecurityIncidentReporter } from "./data/shared/securityIncidents";
import {
  disposeDomainSyncCoordinator,
  getOrCreateDomainSyncCoordinator,
  requestAllDomainSyncLanes,
} from "./data/sync/syncCoordinator";
import { resolveIdentityTrustDomain } from "./data/trustedUserIdentity";
import type { TearleadsOptions } from "./TearleadsOptions";

export class Tearleads {
  readonly apiVersion = new ApiVersion();
  private readonly apiNetworkFailures =
    createListenerSet<[ApiNetworkFailureDetails]>();
  /**
   * Every API request that got no response (plain cancellations excluded),
   * with the transport's secret-free details; hosts forward them to
   * diagnostics. Returns the unsubscribe handle.
   */
  readonly subscribeApiNetworkFailures = (
    listener: (details: ApiNetworkFailureDetails) => void,
  ): (() => void) => this.apiNetworkFailures.subscribe(listener);
  readonly apiRequests: ApiRequestMetrics;
  readonly blobs: Blobs;
  readonly database: Database;
  readonly deviceFirst: DeviceFirst;
  readonly documents: Documents;
  readonly events: Events;
  readonly containerContents: ContainerContents;
  readonly identity: Identity;
  readonly network: Network;
  readonly organizations: Organizations;
  readonly root: Root;
  readonly runtime: Runtime;
  readonly securityIncidents: SecurityIncidents;
  readonly session: Session;
  readonly syncBillingGate: SyncBillingGate;
  /** The signed-in identity's two-factor authentication. */
  readonly twoFactor: TwoFactor;
  /** The signed-in user's devices: list them, and remove one. */
  readonly devices: UserDevices;
  readonly userIdentities: UserIdentities;

  private readonly apiClient: ApiClient;
  private readonly deviceKeys = new InstallDeviceKeyHolder();
  private commitDeviceSession: NonNullable<
    Parameters<
      typeof createTearleadsDeviceSupport
    >[0]["commitAuthenticatedSession"]
  > = () => Promise.reject(new Error("Session is not initialized"));
  private readonly userEncryptionKeyHydrator: UserEncryptionKeyHydrator;
  private readonly documentProjectors: DocumentProjectorRegistry;
  private readonly retireSecurityIncidentScope: () => void;
  private readonly disposeDeviceSupport: () => void;
  private retirePrincipalHistoryProtection = () => {};
  // Tracks the storage/identity pair that owns domain-scoped runtime state.
  private domainScopeKey: string | null = null;
  // Recreated when the storage database, signing identity, or sign-in changes.
  private domainScopeValue: DomainScope = createDomainScope();
  private readonly logErrorHandler: (
    message: string | Error,
    cause?: unknown,
  ) => void;
  private readonly logHandler: (message: string) => void;
  // Rebound to the workflow runtime once it exists; the session is created first.
  private pinLocalUserIdentity: InternalRuntime["pinLocalUserIdentity"] = () =>
    Promise.reject(
      new Error("Trusted user identity runtime is not initialized"),
    );
  private primeProvisionedState: InternalRuntime["primeProvisionedState"] =
    async () => undefined;
  private seedUserDeviceChain: InternalRuntime["seedUserDeviceChain"] = () =>
    undefined;
  private boundUserId: InternalRuntime["boundUserId"] = () =>
    Promise.reject(
      new Error("Trusted user identity runtime is not initialized"),
    );

  constructor(options: TearleadsOptions = {}) {
    const apiBaseUrl = options.apiBaseUrl ?? "";
    this.apiRequests = options.apiRequestMetrics ?? new ApiRequestMetrics();
    this.apiClient = this.createApiClient(apiBaseUrl, options);
    this.blobs = new Blobs(options.blobStore, options.blobStoreFactory);
    this.database = new Database(options.database);
    this.documentProjectors = resolveDocumentProjectorRegistry(
      options.documentProjectors,
    );
    this.events = new Events(options.events, () =>
      this.apiClient.clearWriterProjectionCaches(),
    );
    this.logHandler = options.logger?.log ?? (() => undefined);
    this.logErrorHandler = options.logger?.logError ?? logErrorToConsole;
    const identityTrustDomain = resolveIdentityTrustDomain({
      apiBaseUrl,
      identityTrustDomain: options.identityTrustDomain,
    });
    const security = this.createSecurityIncidents(identityTrustDomain, options);
    this.securityIncidents = security.incidents;
    this.retireSecurityIncidentScope = security.retireScope;
    const deviceSupport = this.createDeviceSupport(
      identityTrustDomain,
      security.report,
    );
    this.userEncryptionKeyHydrator = deviceSupport.hydrator;
    this.disposeDeviceSupport = deviceSupport.dispose;
    this.network = new Network(options.online);
    this.syncBillingGate = new SyncBillingGate();
    const getSession = () => this.session ?? null;
    this.identity = createTearleadsIdentityFacade({
      blobs: this.blobs,
      database: this.database,
      getSession,
      log: this.log,
      options,
    });
    const session = this.createClientSession(
      options,
      security.report,
      identityTrustDomain,
    );
    this.commitDeviceSession = (commitInput) =>
      session.commitDeviceAuthenticatedSession(commitInput);
    this.session = session;
    const runtime = this.createWorkflowRuntime(
      identityTrustDomain,
      options,
      security.report,
    );
    deviceSupport.bindRuntime(runtime, this.network);
    this.bindTrustedIdentityRuntime(runtime);
    this.runtime = runtime.publicRuntime;
    this.documents = createDocuments({
      getDefaultContainerId: () => this.session.containerId,
      runtime,
    });
    this.containerContents = createContainerContents(runtime);
    this.deviceFirst = createDeviceFirst(runtime, this.containerContents);
    this.bindDomainScopeLifecycle(session);
    this.organizations = createOrganizations(
      runtime,
      () => this.deviceFirst.open().reconciler,
    );
    this.root = createRoot(rootRuntimeOf(runtime, this.session));
    // Writes and moves an organization refused for a missing second factor
    // stayed queued; retry them once this session passes one.
    this.twoFactor = createTwoFactor(this.apiClient, this.session, {
      identity: this.identity,
      onSessionVerified: () => requestAllDomainSyncLanes(this.domainScope),
    });
    this.devices = deviceSupport.createDevices(runtime, security.report);
    this.userIdentities = createUserIdentities({
      getOrganizationId: () => this.session.organizationId,
      reportSecurityIncident: security.report,
      identityLinks: runtime.identityLinks,
    });

    this.configureRuntimeHooks(options);
  }

  private createDeviceSupport(
    identityTrustDomain: string | null,
    reportSecurityIncident: SecurityIncidentReporter,
  ) {
    return createTearleadsDeviceSupport({
      api: this.apiClient,
      commitAuthenticatedSession: (commitInput) =>
        this.commitDeviceSession(commitInput),
      currentScope: () => this.currentEncryptionKeyScope(this.session),
      database: this.database,
      deviceKeys: this.deviceKeys,
      getIdentity: () => this.identity,
      identityTrustDomain,
      logError: this.logError,
      reportSecurityIncident,
      session: () => this.session,
    });
  }

  /** Durable incident records in this database, reported to the host's listener. */
  private createSecurityIncidents(
    trustDomain: string | null,
    options: TearleadsOptions,
  ) {
    return createSecurityIncidentService({
      database: this.database,
      logError: this.logError,
      onIncident: options.onSecurityIncident,
      trustDomain,
    });
  }

  /** Trust callbacks reach the workflow runtime, which is created later. */
  private createClientSession(
    options: TearleadsOptions,
    reportSecurityIncident: SecurityIncidentReporter,
    identityTrustDomain: string | null,
  ) {
    const session = createSession({
      identityTrustDomain,
      api: this.apiClient,
      database: this.database,
      documentProjectors: this.documentProjectors,
      identity: this.identity,
      log: this.log,
      logError: this.logError,
      boundUserIdForSigningKey: (signingKeyFingerprint) =>
        this.boundUserId(signingKeyFingerprint),
      ...createInstallDeviceHooks({
        api: this.apiClient,
        boundUserId: (fingerprint) => this.boundUserId(fingerprint),
        database: this.database,
        identityTrustDomain,
        log: this.log,
        onEnrollmentDeferred: (scope) =>
          this.userEncryptionKeyHydrator.scheduleDeferredEnrollmentRetry(scope),
        onUserEncryptionKeysChanged: (scope, secretKeys) => {
          this.deviceKeys.adoptUserEncryptionKeys(secretKeys, scope);
          if (secretKeys.length > 0) {
            this.userEncryptionKeyHydrator.notifyEnrolledKeysReady(
              scope,
              secretKeys.length,
            );
          }
        },
        session: () => this.session,
      }),
      deviceKeys: this.deviceKeys,
      onRemoteSyncReset: () => this.rotateDomainScope(),
      onUserDeviceChainSeeded: (seeded) => this.seedUserDeviceChain(seeded),
      onUserIdentityAvailable: (...args) => this.pinLocalUserIdentity(...args),
      primeProvisionedState: (input) => this.primeProvisionedState(input),
      provisionedSystemContainers: options.provisionedSystemContainers,
      reportSecurityIncident,
    });
    if (options.automaticSessionRenewal !== false)
      this.apiClient.setOnSessionExpired(session.renewExpired);
    return session;
  }

  private createApiClient(
    apiBaseUrl: string,
    options: TearleadsOptions,
  ): ApiClient {
    return new ApiClient(apiBaseUrl, {
      metrics: this.apiRequests,
      streamingDownloads: options.streamingDownloads,
      verificationDeadline: options.verificationDeadline,
      requestSignal: options.requestSignal,
      getIdentity: () => this.identity.signingFingerprint,
      // A native source beats a WebView's navigator.onLine (Android misreports it).
      isOnline: () => this.network.authoritativeOnline,
      networkFailureProbe: options.probeApiNetworkFailures
        ? createApiReachabilityProbe()
        : null,
    });
  }

  /** Rebinds the session's trust callbacks once the runtime exists. */
  private bindTrustedIdentityRuntime(runtime: InternalRuntime): void {
    this.retirePrincipalHistoryProtection =
      runtime.retirePrincipalHistoryProtection;
    this.pinLocalUserIdentity = runtime.pinLocalUserIdentity;
    this.primeProvisionedState = runtime.primeProvisionedState;
    this.seedUserDeviceChain = runtime.seedUserDeviceChain;
    this.boundUserId = (signingKeyFingerprint) =>
      runtime.boundUserId(signingKeyFingerprint);
  }

  private configureRuntimeHooks(options: TearleadsOptions): void {
    // Projection reads cite bundles this identity's database already
    // verified, and the organization directories its policy bundles hold.
    this.apiClient.setVerifiedManifestCitations(
      createVerifiedManifestCitations(
        () => this.database.execSql,
        heldDirectoryCitations,
      ),
    );
    this.apiClient.setOnError((message) => this.logError(message));
    // Authoritative host sources own connectivity; callbacks stay reachability hints.
    this.apiClient.setOnNetworkError(() =>
      this.network.reportReachability(false),
    );
    this.apiClient.setOnNetworkSuccess(() =>
      this.network.reportReachability(true),
    );
    this.apiClient.setOnApiVersion((version) =>
      this.apiVersion.observe(version),
    );
    this.apiClient.setOnNetworkFailure((error) =>
      this.apiNetworkFailures.notify(error.details),
    );
    this.apiClient.setOnPaymentRequired((organizationId) =>
      this.syncBillingGate.notifyPaymentRequired(organizationId),
    );
    if (options.identityProvisioning === "auto") {
      startAutomaticIdentityProvisioning({
        database: this.database,
        generateIdentity: () => this.identity.generate(),
        hasSigningKeyPair: () =>
          Boolean(this.identity.signingKeyPair || this.identity.rootIdentity),
        logError: this.logError,
      });
    }
  }

  private createWorkflowRuntime(
    identityTrustDomain: string | null,
    options: TearleadsOptions,
    reportSecurityIncident: SecurityIncidentReporter,
  ): InternalRuntime {
    return createRuntime({
      api: this.apiClient,
      blobs: this.blobs,
      database: this.database,
      deviceKeys: this.deviceKeys,
      documentProjectors: this.documentProjectors,
      events: this.events,
      getDomainScope: () => this.domainScope,
      identity: this.identity,
      identityTrustDomain,
      log: this.log,
      logError: this.logError,
      network: this.network,
      onOwnUserDeviceChainProgress: (progress) =>
        this.userEncryptionKeyHydrator.syncChainProgress(progress),
      peerScope: options.peerScope ?? null,
      principalHistoryKeyProvider: options.principalHistoryKeyProvider,
      principalMutationTimeoutMs: options.principalMutationTimeoutMs,
      reportSecurityIncident,
      session: this.session,
      syncBillingGate: this.syncBillingGate,
    });
  }

  log = (message: string): void => {
    this.logHandler(message);
  };

  // Preserve the host's return value so best-effort callers can also catch
  // rejected promises from async loggers accepted by the void callback type.
  logError = (message: string | Error, cause?: unknown): void =>
    this.logErrorHandler(message, cause);

  /**
   * A single-use ticket to authenticate the server-events websocket handshake
   * (which cannot carry the bearer header): the one login returned for the
   * first connect of that session, otherwise a freshly minted one. Returns
   * null when no session is active. Pass it to {@link openServerEventsSocket}.
   */
  requestWebSocketTicket(): Promise<string | null> {
    return this.apiClient.requestWebSocketTicket();
  }

  /** Opens the API's server-events socket for a ticket; the API client owns the URL shape. */
  openServerEventsSocket(wsUrl: string, ticket: string): WebSocket {
    return openServerEventsSocket(wsUrl, ticket);
  }

  private bindDomainScopeLifecycle(session: Session): void {
    this.domainScopeKey = this.currentDomainScopeKey();
    const syncScopeAndKeys = () => {
      this.syncDomainScope();
      this.keepDeviceKeyForSession(session);
    };
    this.database.subscribe(syncScopeAndKeys);
    this.identity.subscribe(syncScopeAndKeys);
    // The device key signs only in the session it opened: sign-out, a
    // session the host restored, and another identity each drop it.
    session.subscribe(() => this.keepDeviceKeyForSession(session));
    sessionLifetime(session).onBoundary = () => this.rotateDomainScope();
  }

  private rotateDomainScope(): void {
    const previous = this.domainScopeValue;
    this.domainScopeKey = this.currentDomainScopeKey();
    this.domainScopeValue = createDomainScope();
    this.deviceFirst.dispose();
    disposeDomainSyncCoordinator(previous);
    this.events.clear();
  }

  private currentEncryptionKeyScope(session: Session) {
    return {
      databaseId: this.database.id,
      rootFingerprint: this.identity.signingFingerprint,
      userId: session.userId,
    };
  }

  private keepDeviceKeyForSession(session: Session): void {
    const encryptionScope = this.currentEncryptionKeyScope(session);
    this.deviceKeys.keepOnlyFor(
      {
        authToken: session.authToken,
        rootFingerprint: this.identity.signingFingerprint,
      },
      encryptionScope,
    );
    this.userEncryptionKeyHydrator.hydrate(encryptionScope);
  }

  private currentDomainScopeKey(): string {
    return JSON.stringify([
      this.database.id,
      this.identity.signingFingerprint,
      sessionLifetime(this.session).epoch,
    ]);
  }

  private syncDomainScope(): DomainScope {
    const nextScopeKey = this.currentDomainScopeKey();
    if (this.domainScopeKey === null) {
      this.domainScopeKey = nextScopeKey;
      return this.domainScopeValue;
    }
    if (this.domainScopeKey !== nextScopeKey) {
      const previous = this.domainScopeValue;
      this.domainScopeKey = nextScopeKey;
      this.domainScopeValue = createDomainScope();
      disposeDomainSyncCoordinator(previous);
    }

    return this.domainScopeValue;
  }

  get domainScope(): DomainScope {
    return this.syncDomainScope();
  }

  /** Tears down background work for the active domain scope. */
  dispose(): void {
    this.deviceKeys.dispose();
    const coordinator = getOrCreateDomainSyncCoordinator(this.domainScope);
    this.disposeDeviceSupport();
    this.retireSecurityIncidentScope();
    this.retirePrincipalHistoryProtection();
    this.deviceFirst.dispose();
    coordinator.dispose();
  }
}
