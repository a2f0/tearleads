import type { EngineClient } from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import { useEffect, useMemo, useRef } from "react";
import type { SubscribeHostConnectionFn } from "../../../host/AppHostConfig";
import type { BackgroundSyncController } from "../../../host/BackgroundSyncController";
import { deriveBackgroundSyncState } from "../../../host/BackgroundSyncState";
import type { LocalKeyringFactory } from "../../local-keyring/localKeyringLockSupport";
import type { RuntimeSnapshot } from "../../sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../../sdk/useTearleadsSubscription";
import { useEngineDeviceEnrollment } from "../useEngineDeviceEnrollment";
import { subscribeEngineSliceUpdates } from "../useEngineSlice";
import {
  assembleReadyProfileInputs,
  type BackgroundSyncBridgeRunner,
  cancelBackgroundSyncRetryTimers,
  dispatchBackgroundSyncBridgeEvent,
} from "./backgroundSyncBridgeEffects";
import {
  DEFAULT_CLEAR_RETRY_BASE_DELAY_MS,
  INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
} from "./backgroundSyncBridgeMachine";
import { useLiveSyncCredentialsMeta } from "./useEngineLiveSync";

const NOOP_SUBSCRIBE = () => () => undefined;
const FALSE_SNAPSHOT = () => false;

export interface UseBackgroundSyncBridgeInput {
  readonly apiBaseUrl: string;
  readonly authToken: string | null;
  readonly clearRetryBaseDelayMs?: number | undefined;
  readonly controller: BackgroundSyncController | undefined;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly isLocked: boolean;
  readonly localIdentityNamespace: string | null;
  readonly localIdentityRestoreSettled: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string | null;
  readonly persistence: DatabasePersistenceMode;
  readonly pinCodeEnabled: boolean;
  readonly runtimeReady: boolean;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
  readonly subscribeHostConnection?: SubscribeHostConnectionFn | undefined;
  readonly syncEnabled: boolean;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string | null;
}

function usePendingWriteCountReporter(input: {
  readonly active: boolean;
  readonly controller: BackgroundSyncController | undefined;
  readonly engineClient: EngineClient | null;
}): void {
  const { active, controller, engineClient } = input;
  useEffect(() => {
    if (!controller) return undefined;
    if (!active || !engineClient) {
      controller.setPendingWriteCount(0);
      return undefined;
    }
    let cancelled = false;
    let readSeq = 0;
    const refresh = () => {
      const seq = ++readSeq;
      void engineClient
        .dispatch({ method: "listPendingWrites" })
        .then((response) => {
          if (cancelled || seq !== readSeq) return;
          if (response.kind === "pendingWrites") {
            controller.setPendingWriteCount(response.result.totalCount);
          }
        })
        .catch(() => {
          // Transient queue reads never alter the sealed background profile.
        });
    };
    refresh();
    const unsubscribe = subscribeEngineSliceUpdates(
      engineClient,
      "sync-queues",
      refresh,
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [active, controller, engineClient]);
}

function useReadyBackgroundSyncInputs(
  input: UseBackgroundSyncBridgeInput,
  canRun: boolean,
) {
  const enrollmentCheckEnabled = Boolean(
    canRun &&
      input.runtimeReady &&
      input.engineClient &&
      input.isAuthenticated &&
      input.userId,
  );
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    apiBaseUrl: input.apiBaseUrl,
    enabled: enrollmentCheckEnabled,
    engineClient: input.engineClient,
    userId: input.userId,
  });
  const meta = useLiveSyncCredentialsMeta(input, enrollment);
  const apiOrigin = useMemo(
    () => resolveCanonicalApiOrigin(input.apiBaseUrl),
    [input.apiBaseUrl],
  );
  const {
    authToken,
    createLocalKeyring,
    isAuthenticated,
    localIdentityNamespace,
    organizationId,
    persistence,
    runtimeReady,
    signingFingerprint,
    syncEnabled,
    transparencyTrustManifestJson,
    userId,
  } = input;
  return useMemo(
    () =>
      assembleReadyProfileInputs({
        ...meta,
        apiOrigin,
        authToken,
        createLocalKeyring,
        enabled: canRun,
        enrollmentLoaded,
        isAuthenticated,
        localIdentityNamespace,
        organizationId,
        persistence,
        runtimeReady,
        signingFingerprint,
        syncEnabled,
        transparencyTrustManifestJson,
        userId,
      }),
    [
      apiOrigin,
      authToken,
      canRun,
      createLocalKeyring,
      enrollmentLoaded,
      isAuthenticated,
      localIdentityNamespace,
      meta,
      organizationId,
      persistence,
      runtimeReady,
      signingFingerprint,
      syncEnabled,
      transparencyTrustManifestJson,
      userId,
    ],
  );
}

function useBridgeRunnerRef(
  input: UseBackgroundSyncBridgeInput,
  readyInputs: ReturnType<typeof assembleReadyProfileInputs>,
) {
  const runnerRef = useRef<BackgroundSyncBridgeRunner>({
    clearRetryBaseDelayMs:
      input.clearRetryBaseDelayMs ?? DEFAULT_CLEAR_RETRY_BASE_DELAY_MS,
    clearRetryTimer: null,
    controller: input.controller,
    logError: input.logError,
    mounted: true,
    peerSeedOwner: {},
    previousFingerprint: undefined,
    publishRetryTimer: null,
    queue: Promise.resolve(),
    readyInputs,
    state: INITIAL_BACKGROUND_SYNC_BRIDGE_STATE,
  });
  runnerRef.current.controller = input.controller;
  runnerRef.current.logError = input.logError;
  runnerRef.current.readyInputs = readyInputs;
  runnerRef.current.clearRetryBaseDelayMs =
    input.clearRetryBaseDelayMs ?? DEFAULT_CLEAR_RETRY_BASE_DELAY_MS;

  useEffect(() => {
    const runner = runnerRef.current;
    runner.mounted = true;
    return () => {
      runner.mounted = false;
      cancelBackgroundSyncRetryTimers(runner);
    };
  }, []);
  return runnerRef.current;
}

function shouldClearProfileOnSyncInput(input: {
  readonly canRun: boolean;
  readonly identitySwitched: boolean;
  readonly isAuthenticated: boolean;
  readonly localIdentityRestoreSettled: boolean;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
  readonly syncEnabled: boolean;
}): boolean {
  if (input.identitySwitched || !input.canRun || !input.syncEnabled) {
    return true;
  }
  // Require BOTH local identity restore and session restore to settle before
  // treating a null fingerprint or unauthenticated snapshot as signed-out:
  // CryptoSessionProvider reports sessionRestoreSettled=true (null === null)
  // on cold boot while IdentityProvider is still reading local identities.
  return (
    input.localIdentityRestoreSettled &&
    input.sessionRestoreSettled &&
    (!input.isAuthenticated || input.signingFingerprint === null)
  );
}

/**
 * Synchronizes the native {@link BackgroundSyncController} with user opt-in,
 * PIN-lock state, identity/auth changes, and pending outgoing write counts.
 *
 * Strictly enforces zero E2EE weakening: serializes all publish/clear calls on
 * one queue, retries failed clears via {@link BackgroundSyncBridgeState}, and
 * requires enrolled-device credentials without closing the shared keyring.
 */
export function useBackgroundSyncBridge(
  input: UseBackgroundSyncBridgeInput,
): void {
  const { controller } = input;
  const userEnabled = useTearleadsExternalValue(
    controller?.subscribe ?? NOOP_SUBSCRIBE,
    controller?.isEnabled ?? FALSE_SNAPSHOT,
  );
  const state = deriveBackgroundSyncState({
    pinCodeEnabled: input.pinCodeEnabled,
    userEnabled,
  });
  const canRun =
    controller !== undefined && state.status === "enabled" && !input.isLocked;
  const readyInputs = useReadyBackgroundSyncInputs(input, canRun);
  const publishKey = readyInputs?.publishKey ?? null;
  const runner = useBridgeRunnerRef(input, readyInputs);

  usePendingWriteCountReporter({
    active: Boolean(
      canRun &&
        input.runtimeReady &&
        input.isAuthenticated &&
        input.syncEnabled,
    ),
    controller,
    engineClient: input.engineClient,
  });

  useEffect(() => {
    if (!controller || !input.subscribeHostConnection) return undefined;
    return input.subscribeHostConnection((event) => {
      if (event === "resumed") {
        dispatchBackgroundSyncBridgeEvent(runner, { type: "host-resumed" });
      }
    });
  }, [controller, input.subscribeHostConnection, runner]);

  useEffect(() => {
    if (!controller) return;
    const prevFp = runner.previousFingerprint;
    runner.previousFingerprint = input.signingFingerprint;
    const identitySwitched =
      prevFp !== undefined &&
      prevFp !== null &&
      prevFp !== input.signingFingerprint;

    const mustClear = shouldClearProfileOnSyncInput({
      canRun,
      identitySwitched,
      isAuthenticated: input.isAuthenticated,
      localIdentityRestoreSettled: input.localIdentityRestoreSettled,
      sessionRestoreSettled: input.sessionRestoreSettled,
      signingFingerprint: input.signingFingerprint,
      syncEnabled: input.syncEnabled,
    });

    if (mustClear) {
      dispatchBackgroundSyncBridgeEvent(runner, {
        force: identitySwitched,
        type: "request-clear",
      });
      if (!canRun || !input.syncEnabled || publishKey === null) {
        return;
      }
    }

    if (publishKey !== null) {
      dispatchBackgroundSyncBridgeEvent(runner, {
        publishKey,
        type: "request-publish",
      });
    } else {
      dispatchBackgroundSyncBridgeEvent(runner, {
        type: "cancel-pending-publish",
      });
    }
  }, [
    canRun,
    controller,
    input.isAuthenticated,
    input.localIdentityRestoreSettled,
    input.sessionRestoreSettled,
    input.signingFingerprint,
    input.syncEnabled,
    publishKey,
    runner,
  ]);
}
