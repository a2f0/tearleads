import type { ApiClient } from "@tearleads/api-client";
import {
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import {
  runWithSecurityIncidentReporting,
  type SecurityIncidentReporter,
} from "../../data/shared/securityIncidents";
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
import {
  type DeferredEnrollmentRetryEvent,
  type DeferredEnrollmentRetryState,
  initialDeferredEnrollmentRetryState,
  transitionDeferredEnrollmentRetry,
} from "./deferredEnrollmentRetryState";
import type { InternalRuntime } from "./workflowRuntime";

const MAX_SELF_CHAIN_PAGES = 256;

export type SelfChainApi = Pick<
  ApiClient,
  "getUserDeviceChainResult" | "getUserDeviceKeysResult"
>;

export function sameHydrationScope(
  left: DeviceEncryptionKeyScope,
  right: DeviceEncryptionKeyScope,
): boolean {
  return (
    left.databaseId === right.databaseId &&
    left.rootFingerprint === right.rootFingerprint &&
    left.userId === right.userId
  );
}

function resolveSelfRootIdentity(
  identity: {
    readonly encapsulationKeyPair?:
      | Identity["encapsulationKeyPair"]
      | undefined;
    readonly rootIdentity?: Identity["rootIdentity"] | undefined;
    readonly signingKeyPair?: Identity["signingKeyPair"] | undefined;
  },
  userId: string,
) {
  const rootSigningPublicKey =
    identity.rootIdentity?.signingPublicKey ??
    identity.signingKeyPair?.signingPublicKey;
  const rootRecoveryPublicKey =
    identity.rootIdentity?.encapsulationPublicKey ??
    identity.encapsulationKeyPair?.publicKey;
  return rootSigningPublicKey && rootRecoveryPublicKey
    ? { rootRecoveryPublicKey, rootSigningPublicKey, userId }
    : null;
}

/**
 * Fetches and verifies the signed-in user's own device chain from the API so
 * an install that survived a removal performed by another device can discover
 * and unwrap newly minted key epochs mid-session.
 */
async function fetchVerifiedSelfDeviceChain(input: {
  readonly api: Pick<ApiClient, "getUserDeviceChainResult">;
  readonly identity: {
    readonly encapsulationKeyPair?:
      | Identity["encapsulationKeyPair"]
      | undefined;
    readonly rootIdentity?: Identity["rootIdentity"] | undefined;
    readonly signingKeyPair?: Identity["signingKeyPair"] | undefined;
  };
  readonly userId: string;
}): Promise<UserDeviceChainProgress | null> {
  const identity = resolveSelfRootIdentity(input.identity, input.userId);
  if (!identity) return null;
  const links: UserDeviceStateLink[] = [];
  let afterVersion = 0;
  for (let page = 0; page < MAX_SELF_CHAIN_PAGES; page += 1) {
    const res = await input.api.getUserDeviceChainResult(
      input.userId,
      afterVersion,
      { reportErrors: false },
    );
    if (!res.ok) return null;
    if (res.data.links.length === 0) break;
    links.push(...res.data.links);
    const lastVersion = res.data.links.at(-1)?.state.version ?? afterVersion;
    if (lastVersion <= afterVersion) break;
    afterVersion = lastVersion;
    if (!res.data.head || afterVersion >= res.data.head.version) break;
  }
  if (links.length === 0) return null;
  const verified = await verifyUserDeviceChain({ identity, links });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

export function createPendingRotationRetryScheduler(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly getGeneration?: (() => number) | undefined;
  readonly getRuntime?: (() => InternalRuntime | null) | undefined;
  readonly identityTrustDomain: string | null;
  readonly logError?:
    | ((message: string | Error, cause?: unknown) => void)
    | undefined;
}): (
  scope: DeviceEncryptionKeyScope,
  keyEpochCount: number,
  expectedGeneration?: number,
) => void {
  let retryingRotationKey: string | null = null;
  return (scope, keyEpochCount, expectedGeneration) => {
    const runtime = input.getRuntime?.();
    const identityTrustDomain = input.identityTrustDomain;
    const generation = expectedGeneration ?? input.getGeneration?.();
    const isGenerationCurrent = () =>
      generation === undefined || input.getGeneration?.() === generation;
    if (
      !isGenerationCurrent() ||
      !runtime ||
      !identityTrustDomain ||
      !scope.userId
    ) {
      return;
    }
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
      stillCurrent: () =>
        isGenerationCurrent() &&
        sameHydrationScope(input.currentScope(), scope),
      userId: scope.userId,
    })
      .catch(() => undefined)
      .finally(() => {
        if (retryingRotationKey === retryKey) retryingRotationKey = null;
      });
  };
}

const SELF_REFRESH_COOLDOWN_MS = 5_000;

export function createSelfKeyRefresher(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => {
    readonly encapsulationKeyPair?:
      | Identity["encapsulationKeyPair"]
      | undefined;
    readonly rootIdentity?: Identity["rootIdentity"] | undefined;
    readonly signingKeyPair?: Identity["signingKeyPair"] | undefined;
  };
  readonly getUserDeviceChainResult: ApiClient["getUserDeviceChainResult"];
  readonly getGeneration?: (() => number) | undefined;
  readonly reportSecurityIncident?: SecurityIncidentReporter | undefined;
  readonly syncChainProgress: (
    progress: UserDeviceChainProgress,
  ) => Promise<void>;
}): (scope: DeviceEncryptionKeyScope) => Promise<readonly Uint8Array[]> {
  let selfRefreshKey: string | null = null;
  let selfRefreshPromise: Promise<readonly Uint8Array[]> | null = null;
  let lastFinishedKey: string | null = null;
  let lastFinishedAt = 0;
  return (scope) => {
    if (!scope.userId || !sameHydrationScope(input.currentScope(), scope)) {
      return Promise.resolve(input.deviceKeys.encryptionSecretKeysFor(scope));
    }
    const startedGeneration = input.getGeneration?.();
    const key = JSON.stringify([
      startedGeneration,
      scope.databaseId,
      scope.rootFingerprint,
      scope.userId,
    ]);
    if (selfRefreshKey === key && selfRefreshPromise) {
      return selfRefreshPromise;
    }
    if (
      lastFinishedKey === key &&
      Date.now() - lastFinishedAt < SELF_REFRESH_COOLDOWN_MS
    ) {
      return Promise.resolve(input.deviceKeys.encryptionSecretKeysFor(scope));
    }
    const userId = scope.userId;
    selfRefreshKey = key;
    const loadChain = () =>
      fetchVerifiedSelfDeviceChain({
        api: { getUserDeviceChainResult: input.getUserDeviceChainResult },
        identity: input.getIdentity(),
        userId,
      });
    const run = (
      input.reportSecurityIncident
        ? runWithSecurityIncidentReporting(
            input.reportSecurityIncident,
            {
              objectId: userId,
              objectKind: "user",
              operation: "user.device_chain.refresh",
              organizationId: null,
            },
            loadChain,
          )
        : loadChain()
    )
      .then(async (progress) => {
        if (
          progress &&
          (startedGeneration === undefined ||
            input.getGeneration?.() === startedGeneration)
        ) {
          await input.syncChainProgress(progress);
        }
        return input.deviceKeys.encryptionSecretKeysFor(scope);
      })
      .catch(() => input.deviceKeys.encryptionSecretKeysFor(scope))
      .finally(() => {
        lastFinishedKey = key;
        lastFinishedAt = Date.now();
        if (selfRefreshKey === key) {
          selfRefreshKey = null;
          selfRefreshPromise = null;
        }
      });
    selfRefreshPromise = run;
    return run;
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

const DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS = [
  5_000, 15_000, 30_000,
] as const;

export function createDeferredEnrollmentRetryScheduler(input: {
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly delaysMs?: readonly number[] | undefined;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly retry: (
    scope: DeviceEncryptionKeyScope,
  ) => Promise<
    "enrolled" | "removed" | "unavailable" | "superseded" | undefined
  >;
}) {
  const delays = input.delaysMs ?? DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS;
  let state: DeferredEnrollmentRetryState =
    initialDeferredEnrollmentRetryState();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 1;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const apply = (
    event: DeferredEnrollmentRetryEvent,
    scope?: DeviceEncryptionKeyScope,
  ) => {
    const next = transitionDeferredEnrollmentRetry(state, event);
    if (next === state) return;
    state = next;
    cancelTimer();
    if (next.status === "waiting" && scope) {
      armTimer(scope, next.requestId, next.attempt);
    }
  };

  const armTimer = (
    scope: DeviceEncryptionKeyScope,
    requestId: number,
    attempt: number,
  ) => {
    const delayMs = delays[attempt - 1];
    if (delayMs === undefined) return;
    timer = setTimeout(() => {
      timer = null;
      apply({ requestId, type: "timer_fired" });
      if (state.status !== "retrying" || state.requestId !== requestId) return;
      if (
        !sameHydrationScope(input.currentScope(), scope) ||
        (input.deviceKeys.hasUserEncryptionKeysFor(scope) &&
          !input.deviceKeys.isUnenrolledFor(scope))
      ) {
        apply({
          maxAttempts: delays.length,
          nextRequestId: nextRequestId++,
          requestId,
          retryAgain: false,
          type: "retry_settled",
        });
        return;
      }
      void input
        .retry(scope)
        .then(
          (status) => status === "unavailable",
          () => true,
        )
        .then((retryAgain) => {
          apply(
            {
              maxAttempts: delays.length,
              nextRequestId: nextRequestId++,
              requestId,
              retryAgain,
              type: "retry_settled",
            },
            scope,
          );
        });
    }, delayMs);
  };

  return {
    dispose: () => apply({ type: "dispose" }),
    reset: () => apply({ type: "reset" }),
    schedule(scope: DeviceEncryptionKeyScope) {
      if (!sameHydrationScope(input.currentScope(), scope)) return;
      const scopeKey = JSON.stringify([
        scope.databaseId,
        scope.rootFingerprint,
        scope.userId,
      ]);
      apply(
        {
          maxAttempts: delays.length,
          nextRequestId: nextRequestId++,
          scopeKey,
          type: "schedule",
        },
        scope,
      );
    },
  };
}

export function reportSelfDeviceChainOperation<T>(
  reportSecurityIncident: SecurityIncidentReporter | undefined,
  userId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return reportSecurityIncident
    ? runWithSecurityIncidentReporting(
        reportSecurityIncident,
        {
          objectId: userId,
          objectKind: "user",
          operation: "user.device_chain.refresh",
          organizationId: null,
        },
        operation,
      )
    : operation();
}

export function createTearleadsDevicesFacade(input: {
  readonly api: ApiClient;
  readonly commitAuthenticatedSession: Parameters<
    typeof createUserDevices
  >[0]["commitAuthenticatedSession"];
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
    commitAuthenticatedSession: input.commitAuthenticatedSession,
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
    pinLocalUserIdentity: (userId, candidate, assertCurrent) =>
      input.runtime.pinLocalUserIdentity(userId, candidate, assertCurrent),
    reportSecurityIncident: input.reportSecurityIncident,
    session: input.session,
  });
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
