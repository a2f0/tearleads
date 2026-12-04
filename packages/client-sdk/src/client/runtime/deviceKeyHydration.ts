import type { ApiClient } from "@tearleads/api-client";
import type { UserDeviceChainProgress } from "@tearleads/crypto";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import {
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
import type { InternalRuntime } from "./workflowRuntime";

export function createTearleadsDeviceSupport(input: {
  readonly api: ApiClient;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => Identity;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly session: () => Session;
}) {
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
        deviceKeys: input.deviceKeys,
        identity: input.getIdentity(),
        identityTrustDomain: input.identityTrustDomain,
        onEnrolledKeysReady,
        scope,
        session: input.session(),
      });
    },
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
        identity: input.getIdentity(),
        reportSecurityIncident,
        runtime,
      });
    },
    dispose() {
      unsubscribeNetwork?.();
      unsubscribeNetwork = null;
      hydrator.dispose();
    },
    hydrator,
  };
}

export {
  createTearleadsIdentityFacade,
  startAutomaticIdentityProvisioning,
} from "./deviceKeySelfRefresh";

export interface UserEncryptionKeyHydrator {
  dispose(): void;
  hydrate(scope: DeviceEncryptionKeyScope): void;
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
    input.database.execSql !== input.execSql ||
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
  readonly identityTrustDomain: string | null;
  readonly isDisposed: () => boolean;
  readonly onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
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
      input.isDisposed() ||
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
    const scopeKey = JSON.stringify([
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
      isDisposed: input.isDisposed,
      onEnrolledKeysReady: input.onEnrolledKeysReady,
      onUnenrolled: input.onUnenrolled,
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
  readonly getIdentity: () => Pick<
    Identity,
    "encapsulationKeyPair" | "signingKeyPair"
  >;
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
  isDisposed: () => boolean,
  onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
  ) => void,
): (progress: UserDeviceChainProgress) => Promise<void> {
  let syncingEpochKey: string | null = null;
  let syncingEpochPromise: Promise<void> | null = null;
  return async (progress) => {
    if (isDisposed()) return;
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
    const epochKey = JSON.stringify([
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
          isDisposed,
          onEnrolledKeysReady,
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
  let disposed = false;
  const isDisposed = () => disposed;
  const onEnrolledKeysReady = createPendingRotationRetryScheduler({
    ...input,
    isDisposed,
  });
  const syncChainProgress = createSyncChainProgressRunner(
    input,
    isDisposed,
    onEnrolledKeysReady,
  );
  if (input.api.getUserDeviceChainResult) {
    input.deviceKeys.setUserEncryptionKeyRefresher(
      createSelfKeyRefresher({
        currentScope: input.currentScope,
        deviceKeys: input.deviceKeys,
        getIdentity: input.getIdentity,
        getUserDeviceChainResult: input.api.getUserDeviceChainResult.bind(
          input.api,
        ),
        isDisposed,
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
    identityTrustDomain: input.identityTrustDomain,
    isDisposed,
    onEnrolledKeysReady,
    onUnenrolled: (scope) => scheduleDeferred?.(scope),
    retryEnrollment: retryEnrollment
      ? (scope, onReady) =>
          reportSelfDeviceChainOperation(
            input.reportSecurityIncident,
            scope.userId ?? "",
            () =>
              retryEnrollment(scope, (readyScope, count) => {
                if (!disposed) onReady(readyScope, count);
              }),
          )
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
      disposed = true;
      deferredRetry.dispose();
      input.deviceKeys.setUserEncryptionKeyRefresher(null);
    },
    hydrate: (scope) => void runHydrate(scope, false),
    retryUnenrolled: (scope) => void runHydrate(scope, true),
    scheduleDeferredEnrollmentRetry: deferredRetry.schedule,
    syncChainProgress,
  };
}
