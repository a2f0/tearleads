import type { ApiClient } from "@tearleads/api-client";
import type {
  UserDeviceChainProgress,
  UserDeviceDescriptor,
} from "@tearleads/crypto";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { prepareDeviceDescriptor } from "../../workflows/shared/deviceDescriptorInput";
import type { Identity } from "../identity";
import {
  createInstallDeviceHooks,
  type createUserDevices,
  type DeviceEncryptionKeyScope,
  type InstallDeviceKeyHolder,
  retryInstallEnrollment,
  type UserDevices,
} from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";
import { recoverAdvancedEpochKeys } from "./deviceKeyEpochRecovery";
import {
  createDeferredEnrollmentRetryScheduler,
  createPendingRotationRetryScheduler,
  createSelfKeyRefresher,
  createTearleadsDevicesFacade,
  reportSelfDeviceChainOperation,
  type SelfChainApi,
  sameHydrationScope,
} from "./deviceKeySelfRefresh";
import type { Network } from "./network";
import { createRestoredDeviceSigner } from "./restoredDeviceSigner";
import type { InternalRuntime } from "./workflowRuntime";

/**
 * This install's place in its user's device chain: the hooks a sign-in uses
 * to sign with and enroll the install, the retry of an enrollment a sign-in
 * deferred, and the user encryption keys enrollment yields. Throws a
 * `RangeError` for a descriptor that cannot be sealed.
 */
export function createTearleadsDeviceSupport(input: {
  readonly api: ApiClient;
  /** The user this install's trust store binds a root signing key to. */
  readonly boundUserId: (rootFingerprint: string) => Promise<string | null>;
  readonly commitAuthenticatedSession: Parameters<
    typeof createTearleadsDevicesFacade
  >[0]["commitAuthenticatedSession"];
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  /** What this install is, as the host passed it. */
  readonly deviceDescriptor: UserDeviceDescriptor | null | undefined;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => Identity;
  readonly identityTrustDomain: string | null;
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly session: () => Session;
}) {
  const descriptor = prepareDeviceDescriptor(input.deviceDescriptor);
  let internalRuntime: InternalRuntime | null = null;
  let unsubscribeNetwork: (() => void) | null = null;
  const hydrator = createUserEncryptionKeyHydrator({
    ...input,
    getRuntime: () => internalRuntime,
    retryEnrollment: (scope, onEnrolledKeysReady) => {
      if (!input.identityTrustDomain) return Promise.resolve(undefined);
      return retryInstallEnrollment({
        api: input.api,
        database: input.database,
        descriptor,
        deviceKeys: input.deviceKeys,
        identity: input.getIdentity(),
        identityTrustDomain: input.identityTrustDomain,
        onEnrolledKeysReady,
        scope,
        session: input.session(),
      });
    },
  });
  const restoredSigner = createRestoredDeviceSigner({
    boundUserId: input.boundUserId,
    database: input.database,
    deviceKeys: input.deviceKeys,
    getIdentity: input.getIdentity,
    identityTrustDomain: input.identityTrustDomain,
    logError: input.logError,
    session: input.session,
  });
  return {
    bindRuntime(runtime: InternalRuntime, network?: Network) {
      internalRuntime = runtime;
      unsubscribeNetwork?.();
      unsubscribeNetwork = network
        ? network.subscribe((isOnline) => {
            if (!isOnline) return;
            const scope = input.currentScope();
            if (input.deviceKeys.isUnenrolledFor(scope)) {
              hydrator.retryUnenrolled(scope);
            }
          })
        : null;
    },
    createDevices(
      runtime: InternalRuntime,
      reportSecurityIncident: Parameters<
        typeof createUserDevices
      >[0]["reportSecurityIncident"],
    ): UserDevices {
      return createTearleadsDevicesFacade({
        ...input,
        commitAuthenticatedSession: input.commitAuthenticatedSession,
        identity: input.getIdentity(),
        reportSecurityIncident,
        runtime,
      });
    },
    dispose() {
      hydrator.dispose();
      restoredSigner.dispose();
    },
    // Each change of session, identity, or database reads the keys the new
    // scope holds: its user encryption keys, and a restored session's signer.
    hydrator: {
      ...hydrator,
      hydrate(scope: DeviceEncryptionKeyScope) {
        hydrator.hydrate(scope);
        restoredSigner.restore();
      },
    },
    installHooks: createInstallDeviceHooks({
      api: input.api,
      boundUserId: input.boundUserId,
      database: input.database,
      descriptor,
      identityTrustDomain: input.identityTrustDomain,
      log: input.log,
      onEnrollmentDeferred: (scope) =>
        hydrator.scheduleDeferredEnrollmentRetry(scope),
      onUserEncryptionKeysChanged: (scope, secretKeys) => {
        input.deviceKeys.adoptUserEncryptionKeys(secretKeys, scope);
        if (secretKeys.length > 0) {
          hydrator.notifyEnrolledKeysReady(scope, secretKeys.length);
        }
      },
      session: input.session,
    }),
  };
}

export {
  createTearleadsIdentityFacade,
  startAutomaticIdentityProvisioning,
} from "./deviceKeySelfRefresh";

export interface UserEncryptionKeyHydrator {
  dispose(): void;
  hydrate(scope: DeviceEncryptionKeyScope): void;
  notifyEnrolledKeysReady(
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
  ): void;
  retryUnenrolled(scope: DeviceEncryptionKeyScope): void;
  scheduleDeferredEnrollmentRetry(scope: DeviceEncryptionKeyScope): void;
  syncChainProgress(progress: UserDeviceChainProgress): Promise<void>;
}

type RetryEnrollmentOutcome =
  | "enrolled"
  | "removed"
  | "unavailable"
  | "superseded"
  | undefined;

type RetryEnrollmentFn = (
  scope: DeviceEncryptionKeyScope,
  onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
  ) => void,
) => Promise<RetryEnrollmentOutcome>;

async function hydrateEnrollmentKeys(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly isDisposed?: (() => boolean) | undefined;
  readonly onEnrolledKeysReady?:
    | ((scope: DeviceEncryptionKeyScope, keyEpochCount: number) => void)
    | undefined;
  readonly onUnenrolled?:
    | ((scope: DeviceEncryptionKeyScope) => void)
    | undefined;
  readonly allowEnrollmentRetry: boolean;
  readonly retryEnrollment?: RetryEnrollmentFn | undefined;
  readonly scope: DeviceEncryptionKeyScope;
  readonly userId: string;
}): Promise<RetryEnrollmentOutcome> {
  const enrollment = await loadUserDeviceEnrollment(input.execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  });
  if (
    input.isDisposed?.() ||
    !isSameReadyDatabase(input.database, input.execSql) ||
    !sameHydrationScope(input.currentScope(), input.scope)
  ) {
    return "superseded";
  }
  if (enrollment?.status === "enrolled") {
    const secretKeys = deriveUserEncryptionSecretKeys(
      enrollment.keyEpochSecrets,
    );
    input.deviceKeys.adoptUserEncryptionKeys(secretKeys, input.scope);
    input.onEnrolledKeysReady?.(input.scope, secretKeys.length);
    return "enrolled";
  }
  if (enrollment?.status === "removed") {
    input.deviceKeys.adoptUserEncryptionKeys([], input.scope);
    return "removed";
  }
  input.deviceKeys.markUserEncryptionKeysUnenrolled(input.scope);
  if (input.allowEnrollmentRetry && input.retryEnrollment) {
    return input.retryEnrollment(
      input.scope,
      input.onEnrolledKeysReady ?? (() => undefined),
    );
  }
  input.onUnenrolled?.(input.scope);
  return undefined;
}

function createHydrateRunner(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getGeneration: () => number;
  readonly identityTrustDomain: string | null;
  readonly onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
    expectedGeneration?: number,
  ) => void;
  readonly onUnenrolled?:
    | ((scope: DeviceEncryptionKeyScope) => void)
    | undefined;
  readonly retryEnrollment?: RetryEnrollmentFn | undefined;
}): (
  scope: DeviceEncryptionKeyScope,
  allowEnrollmentRetry: boolean,
) => Promise<RetryEnrollmentOutcome> {
  let hydratingScopeKey: string | null = null;
  let hydratingPromise: Promise<RetryEnrollmentOutcome> | null = null;
  return (scope, allowEnrollmentRetry) => {
    const execSql = input.database.execSql;
    const identityTrustDomain = input.identityTrustDomain;
    if (
      input.database.status !== "ready" ||
      !execSql ||
      !identityTrustDomain ||
      !scope.databaseId ||
      !scope.rootFingerprint ||
      !scope.userId
    ) {
      return Promise.resolve(undefined);
    }
    if (
      input.deviceKeys.hasUserEncryptionKeysFor(scope) &&
      (!allowEnrollmentRetry || !input.deviceKeys.isUnenrolledFor(scope))
    ) {
      return Promise.resolve(undefined);
    }
    const startedGeneration = input.getGeneration();
    const isStale = () => input.getGeneration() !== startedGeneration;
    const scopeKey = JSON.stringify([
      startedGeneration,
      scope.databaseId,
      scope.rootFingerprint,
      scope.userId,
      allowEnrollmentRetry,
    ]);
    if (hydratingScopeKey === scopeKey && hydratingPromise) {
      return hydratingPromise;
    }
    hydratingScopeKey = scopeKey;
    const run = hydrateEnrollmentKeys({
      allowEnrollmentRetry,
      currentScope: input.currentScope,
      database: input.database,
      deviceKeys: input.deviceKeys,
      execSql,
      identityTrustDomain,
      isDisposed: isStale,
      onEnrolledKeysReady: (readyScope, count) => {
        if (!isStale()) {
          input.onEnrolledKeysReady(readyScope, count, startedGeneration);
        }
      },
      onUnenrolled: (unenrolledScope) => {
        if (!isStale()) input.onUnenrolled?.(unenrolledScope);
      },
      retryEnrollment: input.retryEnrollment,
      scope,
      userId: scope.userId,
    })
      .catch(() => undefined)
      .finally(() => {
        if (hydratingScopeKey === scopeKey) {
          hydratingScopeKey = null;
          hydratingPromise = null;
        }
      });
    hydratingPromise = run;
    return run;
  };
}

interface CreateUserEncryptionKeyHydratorInput {
  readonly api: Pick<SelfChainApi, "getUserDeviceKeysResult"> &
    Partial<Pick<SelfChainApi, "getUserDeviceChainResult">>;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deferredEnrollmentRetryDelaysMs?: readonly number[] | undefined;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => {
    readonly encapsulationKeyPair?:
      | Identity["encapsulationKeyPair"]
      | undefined;
    readonly rootIdentity?: Identity["rootIdentity"] | undefined;
    readonly signingKeyPair?: Identity["signingKeyPair"] | undefined;
  };
  readonly getRuntime?: (() => InternalRuntime | null) | undefined;
  readonly identityTrustDomain: string | null;
  readonly logError?:
    | ((message: string | Error, cause?: unknown) => void)
    | undefined;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly retryEnrollment?: RetryEnrollmentFn | undefined;
}

function createSyncChainProgressRunner(
  input: CreateUserEncryptionKeyHydratorInput,
  getGeneration: () => number,
  onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
    expectedGeneration?: number,
  ) => void,
): (progress: UserDeviceChainProgress) => Promise<void> {
  let syncingEpochKey: string | null = null;
  let syncingEpochPromise: Promise<void> | null = null;
  return async (progress) => {
    const identityTrustDomain = input.identityTrustDomain;
    const scope = input.currentScope();
    if (
      !identityTrustDomain ||
      !scope.userId ||
      progress.userId !== scope.userId ||
      progress.head.keyEpoch <=
        input.deviceKeys.encryptionSecretKeysFor(scope).length
    ) {
      return;
    }
    const startedGeneration = getGeneration();
    const isStale = () => getGeneration() !== startedGeneration;
    const epochKey = JSON.stringify([
      startedGeneration,
      scope.databaseId,
      scope.rootFingerprint,
      scope.userId,
      progress.head.version,
    ]);
    if (syncingEpochKey === epochKey && syncingEpochPromise) {
      await syncingEpochPromise;
      return;
    }
    syncingEpochKey = epochKey;
    const run = reportSelfDeviceChainOperation(
      input.reportSecurityIncident,
      scope.userId,
      () =>
        recoverAdvancedEpochKeys({
          ...input,
          identityTrustDomain,
          isDisposed: isStale,
          onEnrolledKeysReady: (readyScope, count) => {
            if (!isStale()) {
              onEnrolledKeysReady(readyScope, count, startedGeneration);
            }
          },
          progress,
          scope,
        }),
    )
      .catch(() => undefined)
      .finally(() => {
        if (syncingEpochKey === epochKey) {
          syncingEpochKey = null;
          syncingEpochPromise = null;
        }
      });
    syncingEpochPromise = run;
    await run;
  };
}

export function createUserEncryptionKeyHydrator(
  input: CreateUserEncryptionKeyHydratorInput,
): UserEncryptionKeyHydrator {
  let generation = 0;
  const getGeneration = () => generation;
  const onEnrolledKeysReady = createPendingRotationRetryScheduler({
    ...input,
    getGeneration,
  });
  const syncChainProgress = createSyncChainProgressRunner(
    input,
    getGeneration,
    onEnrolledKeysReady,
  );
  if (input.api.getUserDeviceChainResult) {
    input.deviceKeys.setUserEncryptionKeyRefresher(
      createSelfKeyRefresher({
        currentScope: input.currentScope,
        deviceKeys: input.deviceKeys,
        getGeneration,
        getIdentity: input.getIdentity,
        getUserDeviceChainResult: input.api.getUserDeviceChainResult.bind(
          input.api,
        ),
        reportSecurityIncident: input.reportSecurityIncident,
        syncChainProgress,
      }),
    );
  }
  let scheduleDeferred: ((scope: DeviceEncryptionKeyScope) => void) | null =
    null;
  const retryEnrollment = input.retryEnrollment;
  const runHydrate = createHydrateRunner({
    currentScope: input.currentScope,
    database: input.database,
    deviceKeys: input.deviceKeys,
    getGeneration,
    identityTrustDomain: input.identityTrustDomain,
    onEnrolledKeysReady,
    onUnenrolled: (scope) => scheduleDeferred?.(scope),
    retryEnrollment: retryEnrollment
      ? (scope, onReady) => {
          const startedGeneration = generation;
          return reportSelfDeviceChainOperation(
            input.reportSecurityIncident,
            scope.userId ?? "",
            () =>
              retryEnrollment(scope, (readyScope, count) => {
                if (generation === startedGeneration) {
                  onReady(readyScope, count);
                }
              }),
          );
        }
      : undefined,
  });
  const deferredRetry = createDeferredEnrollmentRetryScheduler({
    currentScope: input.currentScope,
    delaysMs: input.deferredEnrollmentRetryDelaysMs,
    deviceKeys: input.deviceKeys,
    retry: (scope) => runHydrate(scope, true),
  });
  scheduleDeferred = deferredRetry.schedule;
  return {
    dispose() {
      generation += 1;
      deferredRetry.reset();
      input.deviceKeys.invalidateRefreshers();
    },
    hydrate: (scope) => void runHydrate(scope, false),
    notifyEnrolledKeysReady: (scope, keyEpochCount) => {
      onEnrolledKeysReady(scope, keyEpochCount, generation);
    },
    retryUnenrolled: (scope) => void runHydrate(scope, true),
    scheduleDeferredEnrollmentRetry: deferredRetry.schedule,
    syncChainProgress,
  };
}
