import type { ApiClient } from "@tearleads/api-client";
import {
  assertUserDeviceChainExtendsCheckpoint,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  userDeviceStateCheckpoint,
  verifyUserDeviceHeadArtifacts,
} from "@tearleads/crypto";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import { recordAndRotatePersonalOrganizationAfterDeviceRemoval } from "../organizations";
import {
  createUserDevices,
  type DeviceEncryptionKeyScope,
  type InstallDeviceKeyHolder,
  retryInstallEnrollment,
  type UserDevices,
} from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";
import {
  createDeferredEnrollmentRetryScheduler,
  createPendingRotationRetryScheduler,
  createSelfKeyRefresher,
  type SelfChainApi,
  sameHydrationScope,
} from "./deviceKeySelfRefresh";
import type { Network } from "./network";
import type { InternalRuntime } from "./workflowRuntime";

export function createTearleadsDevicesFacade(input: {
  readonly api: ApiClient;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly identity: Identity;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly reportSecurityIncident: Parameters<
    typeof createUserDevices
  >[0]["reportSecurityIncident"];
  readonly runtime: InternalRuntime;
  readonly session: () => Session;
}): UserDevices {
  return createUserDevices({
    api: input.api,
    database: input.database,
    identity: input.identity,
    identityTrustDomain: input.identityTrustDomain,
    onOtherDeviceRemoved: ({ execSql, stillCurrent, targetKeyEpoch, userId }) =>
      recordAndRotatePersonalOrganizationAfterDeviceRemoval({
        database: input.database,
        execSql,
        identityTrustDomain: input.identityTrustDomain,
        logError: input.logError,
        runtime: input.runtime,
        stillCurrent,
        targetKeyEpoch,
        userId,
      }),
    onSelfRemoved: (authToken) => input.deviceKeys.forgetSession(authToken),
    onUserEncryptionKeysChanged: (scope, secretKeys) =>
      input.deviceKeys.adoptUserEncryptionKeys(secretKeys, scope),
    reportSecurityIncident: input.reportSecurityIncident,
    session: input.session,
  });
}

export function createTearleadsDeviceSupport(input: {
  readonly api: ApiClient;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => Identity;
  readonly identityTrustDomain: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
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

async function recoverAdvancedEpochKeys(input: {
  readonly api: Pick<ApiClient, "getUserDeviceKeysResult">;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => Pick<
    Identity,
    "encapsulationKeyPair" | "signingKeyPair"
  >;
  readonly identityTrustDomain: string;
  readonly onEnrolledKeysReady?:
    | ((scope: DeviceEncryptionKeyScope, keyEpochCount: number) => void)
    | undefined;
  readonly progress: UserDeviceChainProgress;
  readonly scope: DeviceEncryptionKeyScope;
}): Promise<void> {
  const execSql = input.database.execSql;
  if (input.database.status !== "ready" || !execSql || !input.scope.userId) {
    return;
  }
  const identity = input.getIdentity();
  if (!identity.signingKeyPair || !identity.encapsulationKeyPair) return;
  const userId = input.scope.userId;
  const enrollment = await loadUserDeviceEnrollment(execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId,
  });
  if (enrollment?.status !== "enrolled") return;
  assertUserDeviceChainExtendsCheckpoint(input.progress, enrollment.checkpoint);
  const assertScopeCurrent = () => {
    if (
      input.database.execSql !== execSql ||
      !sameHydrationScope(input.currentScope(), input.scope)
    ) {
      throw new Error("Device key refresh superseded by scope change");
    }
  };
  const activeDevice = input.progress.devices.find(
    (device) =>
      device.deviceId === enrollment.deviceId && device.removedVersion === null,
  );
  if (!activeDevice) {
    await saveUserDeviceEnrollment(
      execSql,
      { identityTrustDomain: input.identityTrustDomain, userId },
      {
        status: "removed",
        deviceId: enrollment.deviceId,
      },
      assertScopeCurrent,
    );
    if (
      input.database.execSql === execSql &&
      sameHydrationScope(input.currentScope(), input.scope)
    ) {
      input.deviceKeys.adoptUserEncryptionKeys([], input.scope);
    }
    return;
  }
  const keysResult = await input.api.getUserDeviceKeysResult({
    reportErrors: false,
  });
  if (
    !keysResult.ok ||
    keysResult.data.head.version < input.progress.head.version
  ) {
    return;
  }
  if (keysResult.data.head.stateHash !== input.progress.stateHashes.at(-1)) {
    return;
  }
  const verified = await verifyUserDeviceHeadArtifacts({
    progress: input.progress,
    keyEnvelopes: keysResult.data.keyEnvelopes,
    sealedUserKeyring: keysResult.data.sealedUserKeyring,
  });
  if (!verified.ok) return;
  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: verified.value,
    deviceId: enrollment.deviceId,
    secretKey: enrollment.encapsulationKeyPair.secretKey,
  });
  await saveUserDeviceEnrollment(
    execSql,
    { identityTrustDomain: input.identityTrustDomain, userId },
    {
      ...enrollment,
      status: "enrolled",
      keyEpochSecrets,
      checkpoint: userDeviceStateCheckpoint(input.progress),
    },
    assertScopeCurrent,
  );
  if (
    input.database.execSql === execSql &&
    sameHydrationScope(input.currentScope(), input.scope)
  ) {
    input.deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(keyEpochSecrets),
      input.scope,
    );
    input.onEnrolledKeysReady?.(input.scope, keyEpochSecrets.length);
  }
}

async function hydrateEnrollmentKeys(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly onEnrolledKeysReady?:
    | ((scope: DeviceEncryptionKeyScope, keyEpochCount: number) => void)
    | undefined;
  readonly allowEnrollmentRetry: boolean;
  readonly retryEnrollment?:
    | ((
        scope: DeviceEncryptionKeyScope,
        onEnrolledKeysReady: (
          scope: DeviceEncryptionKeyScope,
          keyEpochCount: number,
        ) => void,
      ) => Promise<
        "enrolled" | "removed" | "unavailable" | "superseded" | undefined
      >)
    | undefined;
  readonly scope: DeviceEncryptionKeyScope;
  readonly userId: string;
}): Promise<"enrolled" | "removed" | "unavailable" | "superseded" | undefined> {
  const enrollment = await loadUserDeviceEnrollment(input.execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  });
  if (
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
  return undefined;
}

function createHydrateRunner(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly identityTrustDomain: string | null;
  readonly onEnrolledKeysReady: (
    scope: DeviceEncryptionKeyScope,
    keyEpochCount: number,
  ) => void;
  readonly retryEnrollment?:
    | ((
        scope: DeviceEncryptionKeyScope,
        onEnrolledKeysReady: (
          scope: DeviceEncryptionKeyScope,
          keyEpochCount: number,
        ) => void,
      ) => Promise<
        "enrolled" | "removed" | "unavailable" | "superseded" | undefined
      >)
    | undefined;
}): (
  scope: DeviceEncryptionKeyScope,
  allowEnrollmentRetry: boolean,
) => Promise<
  "enrolled" | "removed" | "unavailable" | "superseded" | undefined
> {
  let hydratingScopeKey: string | null = null;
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
    const scopeKey = JSON.stringify([
      scope.databaseId,
      scope.rootFingerprint,
      scope.userId,
      allowEnrollmentRetry,
    ]);
    if (hydratingScopeKey === scopeKey) return Promise.resolve(undefined);
    hydratingScopeKey = scopeKey;
    return hydrateEnrollmentKeys({
      allowEnrollmentRetry,
      currentScope: input.currentScope,
      database: input.database,
      deviceKeys: input.deviceKeys,
      execSql,
      identityTrustDomain,
      onEnrolledKeysReady: input.onEnrolledKeysReady,
      retryEnrollment: input.retryEnrollment,
      scope,
      userId: scope.userId,
    })
      .catch(() => undefined)
      .finally(() => {
        if (hydratingScopeKey === scopeKey) hydratingScopeKey = null;
      });
  };
}

export function createUserEncryptionKeyHydrator(input: {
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
  readonly retryEnrollment?:
    | ((
        scope: DeviceEncryptionKeyScope,
        onEnrolledKeysReady: (
          scope: DeviceEncryptionKeyScope,
          keyEpochCount: number,
        ) => void,
      ) => Promise<
        "enrolled" | "removed" | "unavailable" | "superseded" | undefined
      >)
    | undefined;
}): UserEncryptionKeyHydrator {
  let syncingEpochKey: string | null = null;
  let syncingEpochPromise: Promise<void> | null = null;
  const onEnrolledKeysReady = createPendingRotationRetryScheduler(input);
  const syncChainProgress = async (progress: UserDeviceChainProgress) => {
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
    const run = recoverAdvancedEpochKeys({
      ...input,
      identityTrustDomain,
      onEnrolledKeysReady,
      progress,
      scope,
    })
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
  if (input.api.getUserDeviceChainResult) {
    input.deviceKeys.setUserEncryptionKeyRefresher(
      createSelfKeyRefresher({
        currentScope: input.currentScope,
        deviceKeys: input.deviceKeys,
        getIdentity: input.getIdentity,
        getUserDeviceChainResult: input.api.getUserDeviceChainResult.bind(
          input.api,
        ),
        syncChainProgress,
      }),
    );
  }
  const runHydrate = createHydrateRunner({
    currentScope: input.currentScope,
    database: input.database,
    deviceKeys: input.deviceKeys,
    identityTrustDomain: input.identityTrustDomain,
    onEnrolledKeysReady,
    retryEnrollment: input.retryEnrollment,
  });
  const deferredRetry = createDeferredEnrollmentRetryScheduler({
    currentScope: input.currentScope,
    delaysMs: input.deferredEnrollmentRetryDelaysMs,
    deviceKeys: input.deviceKeys,
    retry: (scope) => runHydrate(scope, true),
  });
  return {
    dispose: deferredRetry.dispose,
    hydrate: (scope) => {
      void runHydrate(scope, false);
    },
    retryUnenrolled: (scope) => {
      void runHydrate(scope, true);
    },
    scheduleDeferredEnrollmentRetry: deferredRetry.schedule,
    syncChainProgress,
  };
}
