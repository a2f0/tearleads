import type { ApiClient } from "@tearleads/api-client";
import type { UserDeviceChainProgress } from "@tearleads/crypto";
import type { DocumentProjectorRegistry } from "../../data/documents/documentKinds";
import { deleteDocumentPlacements } from "../../data/persistence/container-contents/documentContainerProjectionPersistence";
import type { DocumentPlacementCleanup } from "../../data/persistence/documents/documentsPersistence";
import type { PrincipalHistoryProtectionLease } from "../../data/principals/principalHistoryProtection";
import type { DomainScope } from "../../data/shared/domainScope";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
import { type ExecSql, unavailableExecSql } from "../../data/sqlite/sqlSchema";
import {
  type LocalUserIdentityCandidate,
  loadPinnedUserIdentity,
  type TrustedUserIdentityResolver,
  type TrustedUserIdentityService,
} from "../../data/trustedUserIdentity";
import type {
  ContainerContentsOrganizationHost,
  ContainerContentsRootAdopter,
} from "../../workflows/container-contents";
import { createContainerContentsOrganizationHost } from "../../workflows/organizations/containerContentsHost";
import { PrincipalPolicyService } from "../../workflows/principals/principalPolicyService";
import {
  createProvisionedStatePrimer,
  type ProvisionedStatePrimer,
} from "../../workflows/registration/provisionedStatePrimer";
import type {
  WorkflowRuntimeAuthInput,
  WorkflowRuntimeCryptoInput,
  WorkflowRuntimeGroups,
  WorkflowRuntimeInfraInput,
  WorkflowRuntimeStateInput,
  WorkflowRuntimeUtilInput,
} from "../../workflows/shared/runtimeInput";
import { getOrCreateOrganizationSyncPauses } from "../../workflows/sync/coordination";
import type { Blobs } from "../blobs";
import type { Identity } from "../identity";
import { sessionLifetime } from "../session";
import type { InstallDeviceKeyHolder } from "../session/installDevice";
import { acknowledgedSessionRoot } from "../session/sessionRootAuthority";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";
import type { Events } from "./events";
import type { Network } from "./network";
import {
  createPrincipalHistoryProtectionCustody,
  type PrincipalHistoryKeyProvider,
} from "./principalHistoryProtection";
import {
  buildPrincipalMutationRuntimeScope,
  createPrincipalMutationApiCustody,
  type PrincipalMutationApi,
} from "./principalMutationApi";
import { adoptSessionRootContainer } from "./rootContainerAdoption";
import {
  bindSessionIdentityResolver,
  createRuntimeIdentityResolution,
} from "./runtimeIdentityResolution";
import { reuseIfShallowEqual } from "./runtimeInputReuse";
import { createRuntimeSubscription } from "./runtimeSubscription";
import type { SyncBillingGate } from "./syncBillingGate";

type HostWorkflowRuntimeUtilInput = Omit<
  WorkflowRuntimeUtilInput,
  "reportSecurityIncident"
>;

export interface WorkflowRuntimeInput
  extends Omit<WorkflowRuntimeGroups, "util"> {
  readonly util: HostWorkflowRuntimeUtilInput;
}

export type RuntimeListener = () => void;

export interface Runtime {
  readonly version: number;
  input(containerId?: string | null | undefined): WorkflowRuntimeInput;
  subscribe(listener: RuntimeListener): () => void;
}

export interface InternalWorkflowRuntimeInput extends WorkflowRuntimeGroups {
  readonly apiClient: PrincipalMutationApi;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  /** Bound to this snapshot's API client, executor, and history custody. */
  readonly principalPolicies: PrincipalPolicyService;
}

export interface InternalRuntime {
  /** Resolved once by the composition root; constant for the client's life. */
  readonly identityTrustDomain: string | null;
  identityLinks: Pick<
    TrustedUserIdentityService,
    | "createLink"
    | "createLinkFor"
    | "verifyLink"
    | "loadAdmissionPin"
    | "resolvePinned"
    | "resolveVerified"
    | "requireVerified"
  >;
  retirePrincipalHistoryProtection(): void;
  readonly sessionGeneration: number;
  /** Storage and session custody, stable through transport token renewal. */
  readonly scopeGeneration: number;
  readonly adoptRootContainer: ContainerContentsRootAdopter;
  readonly deleteDocumentPlacements: DocumentPlacementCleanup;
  readonly containerContentsOrganizations: ContainerContentsOrganizationHost;
  readonly publicRuntime: Runtime;
  boundUserId(signingKeyFingerprint: string): Promise<string | null>;
  pinLocalUserIdentity(
    userId: string,
    candidate: LocalUserIdentityCandidate,
    assertCurrent?: () => void,
  ): Promise<void>;
  readonly primeProvisionedState: ProvisionedStatePrimer;
  workflowInput(
    containerId?: string | null | undefined,
  ): InternalWorkflowRuntimeInput;
}

interface WorkflowRuntimeDependencies {
  api: ApiClient;
  blobs: Blobs;
  database: Database;
  /** The device key and user encryption keys for the active session; absent in harnesses. */
  deviceKeys?:
    | Pick<
        InstallDeviceKeyHolder,
        "encryptionSecretKeysFor" | "for" | "subscribe"
      >
    | undefined;
  documentProjectors: DocumentProjectorRegistry;
  events: Events;
  getDomainScope: () => DomainScope;
  identity: Identity;
  identityTrustDomain: string | null;
  log: (message: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
  network: Network;
  onOwnUserDeviceChainProgress?:
    | ((progress: UserDeviceChainProgress) => Promise<void>)
    | undefined;
  peerScope?: string | null;
  principalHistoryKeyProvider?: PrincipalHistoryKeyProvider | undefined;
  principalMutationTimeoutMs?: number | undefined;
  reportSecurityIncident: SecurityIncidentReporter;
  session: Session;
  syncBillingGate?: SyncBillingGate | undefined;
}

function currentDeviceArtifactSigner(
  dependencies: WorkflowRuntimeDependencies,
) {
  return (
    dependencies.deviceKeys?.for({
      authToken: dependencies.session.authToken,
      rootFingerprint: dependencies.identity.signingFingerprint,
    }) ?? null
  );
}

function createRuntimeMutationApi(
  dependencies: WorkflowRuntimeDependencies,
  readGeneration: () => number,
  readSessionGeneration: () => number,
) {
  return createPrincipalMutationApiCustody({
    api: dependencies.api,
    readSessionGeneration,
    signIn: sessionLifetime(dependencies.session),
    principalMutationTimeoutMs: dependencies.principalMutationTimeoutMs,
    readScope: () =>
      buildPrincipalMutationRuntimeScope({
        artifactSigner: currentDeviceArtifactSigner(dependencies),
        database: dependencies.getDomainScope(),
        databaseReady: dependencies.database.status === "ready",
        execSql: () =>
          sessionLifetime(dependencies.session).bind(
            dependencies.database.requireExecSql("principal mutation"),
          ),
        generation: readGeneration(),
        identityTrustDomain: dependencies.identityTrustDomain,
        isAuthenticated: dependencies.session.isAuthenticated,
        signingFingerprint: dependencies.identity.signingFingerprint,
        signingKeyPair: dependencies.identity.signingKeyPair,
        userId: dependencies.session.userId,
      }),
  });
}

/** Priming reads the runtime's database, identity and trust pins; it pins nothing. */
function createRuntimeProvisioningPrimer(
  dependencies: WorkflowRuntimeDependencies,
  bindLease: () => PrincipalHistoryProtectionLease | undefined,
  readyExecSql: () => ExecSql | null,
  deviceSigner: TrustedUserIdentityResolver["deviceSigner"],
): ProvisionedStatePrimer {
  return createProvisionedStatePrimer({
    bindLease,
    deviceSigner,
    deviceSigningFingerprint: () =>
      currentDeviceArtifactSigner(dependencies)?.fingerprint ?? null,
    execSqlFor: (database) =>
      dependencies.database.client === database ? readyExecSql() : null,
    loadPinnedIdentity: async (execSql, userId) =>
      dependencies.identityTrustDomain
        ? loadPinnedUserIdentity({
            execSql,
            identityTrustDomain: dependencies.identityTrustDomain,
            userId,
          })
        : null,
    logError: dependencies.logError,
    signingFingerprint: () => dependencies.identity.signingFingerprint,
  });
}

function sessionExecutor(
  dependencies: WorkflowRuntimeDependencies,
): ExecSql | null {
  const execSql = dependencies.database.execSql;
  return dependencies.database.status === "ready" && execSql
    ? sessionLifetime(dependencies.session).bind(execSql)
    : null;
}

function createRuntimeHistoryProtection(
  dependencies: WorkflowRuntimeDependencies,
  readGeneration: () => number,
) {
  return createPrincipalHistoryProtectionCustody({
    keyProvider: dependencies.principalHistoryKeyProvider,
    readScope: () => {
      const signingFingerprint = dependencies.identity.signingFingerprint;
      const identityTrustDomain = dependencies.identityTrustDomain;
      if (
        !signingFingerprint ||
        !identityTrustDomain ||
        dependencies.database.status !== "ready"
      )
        return null;
      return {
        signingFingerprint,
        identityTrustDomain,
        database: dependencies.database.requireExecSql(
          "principal history protection",
        ),
        generation: readGeneration(),
      };
    },
  });
}

export function createRuntime(
  dependencies: WorkflowRuntimeDependencies,
): InternalRuntime {
  const readyExecSql = () => sessionExecutor(dependencies);
  const runtimeSubscription = createRuntimeSubscription(dependencies);
  const { trustedUserIdentityService, resolveTrustedUserIdentity } =
    createRuntimeIdentityResolution(
      dependencies,
      readyExecSql,
      () => runtimeSubscription.recoveryGeneration,
    );
  const historyProtection = createRuntimeHistoryProtection(
    dependencies,
    () => runtimeSubscription.recoveryGeneration,
  );
  const runtimeInput = createRuntimeInputFactory(
    dependencies,
    bindSessionIdentityResolver(
      resolveTrustedUserIdentity,
      sessionLifetime(dependencies.session),
    ),
    historyProtection.bind,
    createRuntimeMutationApi(
      dependencies,
      () => runtimeSubscription.mutationGeneration,
      () => runtimeSubscription.sessionGeneration,
    ).bind,
  );

  return {
    identityTrustDomain: dependencies.identityTrustDomain,
    identityLinks: trustedUserIdentityService,
    retirePrincipalHistoryProtection: historyProtection.retire,
    get scopeGeneration() {
      return runtimeSubscription.mutationGeneration;
    },
    get sessionGeneration() {
      return runtimeSubscription.sessionGeneration;
    },
    adoptRootContainer: (input) =>
      adoptSessionRootContainer(dependencies, input),
    deleteDocumentPlacements,
    containerContentsOrganizations: createContainerContentsOrganizationHost(
      () => runtimeSubscription.sessionGeneration,
    ),
    boundUserId: (signingKeyFingerprint) =>
      trustedUserIdentityService.boundUserId(signingKeyFingerprint),
    async pinLocalUserIdentity(userId, candidate, assertCurrent) {
      await runWithSecurityIncidentReporting(
        dependencies.reportSecurityIncident,
        {
          objectId: userId,
          objectKind: "user",
          operation: "user.identity.pin_local",
          organizationId: dependencies.session.organizationId,
        },
        () =>
          trustedUserIdentityService.pinLocal(userId, candidate, assertCurrent),
      );
    },
    primeProvisionedState: createRuntimeProvisioningPrimer(
      dependencies,
      historyProtection.bind,
      readyExecSql,
      resolveTrustedUserIdentity.deviceSigner,
    ),
    publicRuntime: {
      get version() {
        return runtimeSubscription.version;
      },
      input: runtimeInput.hostInput,
      subscribe: runtimeSubscription.subscribe,
    },
    workflowInput: runtimeInput.workflowInput,
  };
}

interface RuntimeInputFactory {
  hostInput(containerId?: string | null | undefined): WorkflowRuntimeInput;
  workflowInput(
    containerId?: string | null | undefined,
  ): InternalWorkflowRuntimeInput;
}

function sessionAuthInput({
  session,
  identity,
}: WorkflowRuntimeDependencies): WorkflowRuntimeAuthInput {
  const signingFingerprint = identity.snapshot.signingFingerprint;
  return {
    defaultOrganizationId: session.defaultOrganizationId,
    rootContainerId: acknowledgedSessionRoot(session, signingFingerprint),
    isAuthenticated: session.isAuthenticated,
    isRoot: session.isRoot,
    organizationId: session.organizationId,
    userId: session.userId,
  };
}

function runtimeInputUtilities(
  dependencies: WorkflowRuntimeDependencies,
  util: WorkflowRuntimeUtilInput | undefined,
): WorkflowRuntimeUtilInput {
  if (
    !util ||
    util.log !== dependencies.log ||
    util.logError !== dependencies.logError ||
    util.reportSecurityIncident !== dependencies.reportSecurityIncident
  ) {
    util = {
      isRemoteSyncBlocked: (organizationId, direction = "push") =>
        getOrCreateOrganizationSyncPauses(
          dependencies.getDomainScope(),
        ).holdsSync(organizationId) ||
        (direction === "push" &&
          (dependencies.syncBillingGate?.isBlockedForOrganization(
            organizationId,
          ) ??
            false)),
      log: dependencies.log,
      logError: dependencies.logError,
      reportSecurityIncident: dependencies.reportSecurityIncident,
    };
  }
  return util;
}

function buildRuntimeCryptoInput(
  dependencies: WorkflowRuntimeDependencies,
): WorkflowRuntimeCryptoInput {
  return {
    artifactSigner: currentDeviceArtifactSigner(dependencies),
    encapsulationKeyPair: dependencies.identity.encapsulationKeyPair,
    signingFingerprint: dependencies.identity.signingFingerprint,
    signingKeyPair: dependencies.identity.signingKeyPair,
    ...(dependencies.deviceKeys
      ? {
          userEncryptionSecretKeys:
            dependencies.deviceKeys.encryptionSecretKeysFor({
              databaseId: dependencies.database.id,
              rootFingerprint: dependencies.identity.signingFingerprint,
              userId: dependencies.session.userId,
            }),
        }
      : {}),
  };
}

function createRuntimeInputFactory(
  dependencies: WorkflowRuntimeDependencies,
  bindIdentityResolver: () => TrustedUserIdentityResolver,
  bindHistoryProtection: () => PrincipalHistoryProtectionLease | undefined,
  bindMutationApi: () => PrincipalMutationApi,
): RuntimeInputFactory {
  let auth: WorkflowRuntimeAuthInput | undefined;
  let crypto: WorkflowRuntimeCryptoInput | undefined;
  let infra: WorkflowRuntimeInfraInput | undefined;
  let state: WorkflowRuntimeStateInput | undefined;
  let util: WorkflowRuntimeUtilInput | undefined;
  let hostUtil: HostWorkflowRuntimeUtilInput | undefined;

  const workflowInput = (
    containerId?: string | null | undefined,
  ): InternalWorkflowRuntimeInput => {
    const dbStatus = dependencies.database.status;
    const execSql = sessionExecutor(dependencies) ?? unavailableExecSql;
    const nextContainerId =
      (containerId === undefined
        ? dependencies.session.containerId
        : containerId) ?? null;

    auth = reuseIfShallowEqual(auth, sessionAuthInput(dependencies));
    crypto = reuseIfShallowEqual(crypto, buildRuntimeCryptoInput(dependencies));
    infra = reuseIfShallowEqual(infra, {
      blobStore: sessionLifetime(dependencies.session).bindBlobStore(
        dependencies.blobs.store,
      ),
      dbStatus,
      documentProjectors: dependencies.documentProjectors,
      // Runtime consumers branch on dbStatus before touching SQLite. The
      // fallback preserves the runtime shape and catches lifecycle bugs.
      execSql,
    });
    state = reuseIfShallowEqual(state, {
      containerId: nextContainerId,
      domainScope: dependencies.getDomainScope(),
      events: dependencies.events.events,
      // Resolved sync-online: workflows treat local-only mode exactly like being
      // offline (no server I/O), while `tearleads.network` stays the truthful
      // connectivity signal for host/UI. See Session.syncEnabled.
      online: dependencies.network.online && dependencies.session.syncEnabled,
      peerScope: dependencies.peerScope ?? null,
      serverEventsConnected: dependencies.events.connected,
      serverEventsConnectionGeneration:
        dependencies.events.connectionGeneration,
      serverEventsPendingConnectAttempt:
        dependencies.events.pendingConnectAttempt,
    });
    util = runtimeInputUtilities(dependencies, util);

    const apiClient = bindMutationApi();
    const resolveTrustedUserIdentity = bindIdentityResolver();
    return {
      apiClient,
      auth,
      crypto,
      infra,
      state,
      util,
      resolveTrustedUserIdentity,
      // Binds this snapshot's lease now; work on an older snapshot keeps its own.
      principalPolicies: new PrincipalPolicyService({
        apiClient,
        infra,
        state,
        util,
        resolveTrustedUserIdentity,
        withPrincipalHistoryProtection: bindHistoryProtection(),
      }),
    };
  };

  return {
    hostInput(containerId) {
      const {
        apiClient: _apiClient,
        resolveTrustedUserIdentity: _resolveTrustedUserIdentity,
        principalPolicies: _principalPolicies,
        util: workflowUtil,
        ...input
      } = workflowInput(containerId);
      hostUtil = reuseIfShallowEqual(hostUtil, {
        isRemoteSyncBlocked: workflowUtil.isRemoteSyncBlocked,
        log: workflowUtil.log,
        logError: workflowUtil.logError,
      });
      return { ...input, util: hostUtil };
    },
    workflowInput,
  };
}
