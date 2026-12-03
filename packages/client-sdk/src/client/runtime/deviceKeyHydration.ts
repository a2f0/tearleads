import type { ApiClient } from "@tearleads/api-client";
import {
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
import type { TearleadsOptions } from "../../TearleadsOptions";
import type { Blobs } from "../blobs";
import { createIdentity, type Identity } from "../identity";
import {
  flushPendingPersonalOrgRotation,
  recordAndRotatePersonalOrganizationAfterDeviceRemoval,
} from "../organizations";
import {
  createUserDevices,
  type DeviceEncryptionKeyScope,
  type InstallDeviceKeyHolder,
  type UserDevices,
} from "../session/installDevice";
import type { Session } from "../session/sessionTypes";
import type { Database } from "./database";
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
    onOtherDeviceRemoved: (stillCurrent, targetKeyEpoch) =>
      recordAndRotatePersonalOrganizationAfterDeviceRemoval({
        database: input.database,
        identityTrustDomain: input.identityTrustDomain,
        logError: input.logError,
        runtime: input.runtime,
        stillCurrent,
        targetKeyEpoch,
        userId: input.session().userId,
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
  return {
    bindRuntime(runtime: InternalRuntime) {
      internalRuntime = runtime;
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
    hydrator: createUserEncryptionKeyHydrator({
      ...input,
      getRuntime: () => internalRuntime,
    }),
  };
}

export function createTearleadsIdentityFacade(input: {
  readonly blobs: Blobs;
  readonly database: Database;
  readonly getSession: () => Session | null;
  readonly log: (message: string) => void;
  readonly options: TearleadsOptions;
}): Identity {
  return createIdentity(input.options.identity, input.blobs, input.log, {
    assertReadyForGeneration: () => {
      if (input.database.status !== "ready")
        throw new Error("identity.generate requires a ready SQLite database.");
    },
    bootstrapLocalRootContainer: async (isCurrent) => {
      const current = input.getSession();
      if (!current)
        throw new Error("identity.generate requires an initialized session.");
      return current.bootstrapLocalRootContainer(isCurrent);
    },
    getUserId: () => input.getSession()?.userId ?? null,
  });
}

export interface UserEncryptionKeyHydrator {
  hydrate(scope: DeviceEncryptionKeyScope): void;
  syncChainProgress(progress: UserDeviceChainProgress): Promise<void>;
}

function sameHydrationScope(
  left: DeviceEncryptionKeyScope,
  right: DeviceEncryptionKeyScope,
): boolean {
  return (
    left.databaseId === right.databaseId &&
    left.rootFingerprint === right.rootFingerprint &&
    left.userId === right.userId
  );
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
  readonly scope: DeviceEncryptionKeyScope;
  readonly userId: string;
}): Promise<void> {
  const enrollment = await loadUserDeviceEnrollment(input.execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  });
  if (
    input.database.execSql !== input.execSql ||
    !sameHydrationScope(input.currentScope(), input.scope)
  ) {
    return;
  }
  if (input.deviceKeys.hasUserEncryptionKeysFor(input.scope)) return;
  const secretKeys =
    enrollment?.status === "enrolled"
      ? deriveUserEncryptionSecretKeys(enrollment.keyEpochSecrets)
      : [];
  input.deviceKeys.adoptUserEncryptionKeys(secretKeys, input.scope);
  if (secretKeys.length > 0) {
    input.onEnrolledKeysReady?.(input.scope, secretKeys.length);
  }
}

function createPendingRotationRetryScheduler(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly getRuntime?: (() => InternalRuntime | null) | undefined;
  readonly identityTrustDomain: string | null;
  readonly logError?:
    | ((message: string | Error, cause?: unknown) => void)
    | undefined;
}): (scope: DeviceEncryptionKeyScope, keyEpochCount: number) => void {
  let retryingRotationKey: string | null = null;
  return (scope, keyEpochCount) => {
    const runtime = input.getRuntime?.();
    const identityTrustDomain = input.identityTrustDomain;
    if (!runtime || !identityTrustDomain || !scope.userId) return;
    const retryKey = JSON.stringify([
      scope.databaseId,
      scope.rootFingerprint,
      scope.userId,
      keyEpochCount,
    ]);
    if (retryingRotationKey === retryKey) return;
    retryingRotationKey = retryKey;
    void flushPendingPersonalOrgRotation({
      currentKeyEpoch: keyEpochCount,
      database: input.database,
      identityTrustDomain,
      logError: input.logError ?? (() => undefined),
      runtime,
      stillCurrent: () => sameHydrationScope(input.currentScope(), scope),
      userId: scope.userId,
    })
      .catch(() => undefined)
      .finally(() => {
        if (retryingRotationKey === retryKey) retryingRotationKey = null;
      });
  };
}

export function createUserEncryptionKeyHydrator(input: {
  readonly api: Pick<ApiClient, "getUserDeviceKeysResult">;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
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
}): UserEncryptionKeyHydrator {
  let hydratingScopeKey: string | null = null;
  let syncingEpochKey: string | null = null;
  let syncingEpochPromise: Promise<void> | null = null;
  const onEnrolledKeysReady = createPendingRotationRetryScheduler(input);
  return {
    hydrate(scope) {
      const execSql = input.database.execSql;
      const identityTrustDomain = input.identityTrustDomain;
      if (
        input.database.status !== "ready" ||
        !execSql ||
        !identityTrustDomain ||
        !scope.databaseId ||
        !scope.rootFingerprint ||
        !scope.userId ||
        input.deviceKeys.hasUserEncryptionKeysFor(scope)
      ) {
        return;
      }
      const scopeKey = JSON.stringify([
        scope.databaseId,
        scope.rootFingerprint,
        scope.userId,
      ]);
      if (hydratingScopeKey === scopeKey) return;
      hydratingScopeKey = scopeKey;
      void hydrateEnrollmentKeys({
        currentScope: input.currentScope,
        database: input.database,
        deviceKeys: input.deviceKeys,
        execSql,
        identityTrustDomain,
        onEnrolledKeysReady,
        scope,
        userId: scope.userId,
      })
        .catch(() => undefined)
        .finally(() => {
          if (hydratingScopeKey === scopeKey) hydratingScopeKey = null;
        });
    },
    async syncChainProgress(progress) {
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
    },
  };
}

export function startAutomaticIdentityProvisioning(input: {
  readonly database: Database;
  readonly hasSigningKeyPair: () => boolean;
  readonly generateIdentity: () => Promise<unknown>;
  readonly logError: (message: string | Error, cause?: unknown) => void;
}): void {
  let provisioned = false;
  let provisioningPromise: Promise<void> | null = null;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = null;
  };
  const maybeProvision = () => {
    if (provisioned || input.hasSigningKeyPair()) {
      stop();
      return;
    }
    if (provisioningPromise || input.database.status !== "ready") {
      return;
    }
    provisioningPromise = input
      .generateIdentity()
      .then(() => {
        provisioned = true;
        stop();
      })
      .catch((error: unknown) => {
        try {
          input.logError("Automatic identity provisioning failed", error);
        } catch {
          // Keep background provisioning failures from surfacing as unhandled rejections.
        }
      })
      .finally(() => {
        provisioningPromise = null;
      });
  };
  unsubscribe = input.database.subscribe(maybeProvision);
  void Promise.resolve().then(maybeProvision);
}
