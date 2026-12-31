import type { EngineClient } from "@tearleads/client-sdk";
import {
  buildLiveSyncTarget,
  computeCredentialsFingerprint,
  DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS,
  type EngineLiveSyncSessionTarget,
  type EngineLiveSyncState,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  type LiveSyncSigner,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveLiveSyncCallerKeys,
  resolveLiveSyncSigner,
  resolveSignerDeviceId,
  transitionEngineLiveSyncState,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useMemo, useRef } from "react";
import type { SubscribeHostConnectionFn } from "../../../host/AppHostConfig";
import type { RuntimeSnapshot } from "../../sdk/TearleadsProvider";
import { useEngineDeviceEnrollment } from "../useEngineDeviceEnrollment";
import {
  applyLiveSyncInputs,
  clearPendingRetryTimer,
  handleHostConnectionEvent,
  type LiveSyncRunnerRefs,
  restartLiveSync,
} from "./engineLiveSyncEffects";

export { resolveCanonicalApiOrigin };

export interface UseEngineLiveSyncInput {
  readonly apiBaseUrl: string;
  readonly authToken: string | null;
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly log?: ((message: string) => void) | undefined;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  /**
   * The engine refused the keys, because this device was removed. A stored record
   * that says so is not enough: an install that signs out removes itself first.
   */
  readonly onDeviceRemoved?: (() => void) | undefined;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly signingFingerprint: string | null;
  readonly startRetryBaseDelayMs?: number | undefined;
  readonly subscribeHostConnection?: SubscribeHostConnectionFn | undefined;
  readonly syncEnabled: boolean;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string | null;
}

export function useLiveSyncCredentialsMeta(
  input: Pick<
    UseEngineLiveSyncInput,
    "crypto" | "organizationId" | "signingFingerprint" | "userId"
  >,
  enrollment: ReturnType<typeof useEngineDeviceEnrollment>["enrollment"],
) {
  const { crypto, organizationId, signingFingerprint, userId } = input;
  const enrolledDevice = enrollment?.status === "enrolled" ? enrollment : null;
  const signer = useMemo<LiveSyncSigner | null>(
    () => resolveLiveSyncSigner(enrollment, crypto, signingFingerprint),
    [crypto, enrollment, signingFingerprint],
  );
  const encryptionKeys = useMemo(
    () => resolveEncryptionSecretKeys(crypto),
    [crypto],
  );
  const callerKeys = useMemo(
    () => resolveLiveSyncCallerKeys(crypto, signingFingerprint),
    [crypto, signingFingerprint],
  );
  const deviceId = useMemo(
    () =>
      enrolledDevice?.deviceId ??
      resolveSignerDeviceId(crypto, signingFingerprint),
    [crypto, enrolledDevice?.deviceId, signingFingerprint],
  );
  const credentialsFingerprint = useMemo(
    () =>
      userId && organizationId
        ? computeCredentialsFingerprint({
            encryptionKeys,
            openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
            organizationId,
            signer,
            userId,
          })
        : null,
    [
      callerKeys.openRootSigningFingerprint,
      encryptionKeys,
      organizationId,
      signer,
      userId,
    ],
  );
  return useMemo(
    () => ({ credentialsFingerprint, deviceId, encryptionKeys, signer }),
    [credentialsFingerprint, deviceId, encryptionKeys, signer],
  );
}

function useDerivedLiveSyncInputs(input: UseEngineLiveSyncInput) {
  const { organizationId, userId } = input;
  const enrollmentCheckEnabled = Boolean(
    input.enabled && input.engineClient && input.isAuthenticated && userId,
  );
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    apiBaseUrl: input.apiBaseUrl,
    enabled: enrollmentCheckEnabled,
    engineClient: input.engineClient,
    userId,
  });
  const { credentialsFingerprint, deviceId, signer } =
    useLiveSyncCredentialsMeta(input, enrollment);
  const apiOrigin = useMemo(
    () => resolveCanonicalApiOrigin(input.apiBaseUrl),
    [input.apiBaseUrl],
  );
  const {
    authToken,
    enabled,
    engineClient,
    isAuthenticated,
    online,
    syncEnabled,
    transparencyTrustManifestJson,
  } = input;
  const target = useMemo(
    () =>
      enrollmentCheckEnabled && !enrollmentLoaded
        ? null
        : buildLiveSyncTarget({
            apiOrigin,
            authToken,
            credentialsFingerprint,
            deviceId,
            enabled,
            engineClient,
            isAuthenticated,
            online,
            organizationId,
            syncEnabled,
            transparencyTrustManifestJson,
            userId,
          }),
    [
      apiOrigin,
      authToken,
      credentialsFingerprint,
      deviceId,
      enabled,
      engineClient,
      enrollmentCheckEnabled,
      enrollmentLoaded,
      isAuthenticated,
      online,
      organizationId,
      syncEnabled,
      transparencyTrustManifestJson,
      userId,
    ],
  );

  return { signer, target };
}

function useLiveSyncRunnerRefs(input: {
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly onDeviceRemoved: () => void;
  readonly signer: LiveSyncSigner | null;
  readonly signingFingerprint: string | null;
  readonly startRetryBaseDelayMs: number | undefined;
}): LiveSyncRunnerRefs {
  const stateRef = useRef<EngineLiveSyncState>(INITIAL_ENGINE_LIVE_SYNC_STATE);
  const activeClientRef = useRef<EngineClient | null>(null);
  const syncStartedClientRef = useRef<EngineClient | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryBaseDelayMsRef = useRef<number>(
    input.startRetryBaseDelayMs ?? DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS,
  );
  retryBaseDelayMsRef.current =
    input.startRetryBaseDelayMs ?? DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS;
  const mountedRef = useRef(true);
  const signerRef = useRef(input.signer);
  signerRef.current = input.signer;
  const cryptoRef = useRef(input.crypto);
  cryptoRef.current = input.crypto;
  const signingFingerprintRef = useRef(input.signingFingerprint);
  signingFingerprintRef.current = input.signingFingerprint;
  const sessionTargetRef = useRef<EngineLiveSyncSessionTarget | null>(null);
  const suspendedRef = useRef(false);
  const logErrorRef = useRef(input.logError);
  logErrorRef.current = input.logError;
  const onDeviceRemovedRef = useRef(input.onDeviceRemoved);
  onDeviceRemovedRef.current = input.onDeviceRemoved;
  return useMemo<LiveSyncRunnerRefs>(
    () => ({
      activeClientRef,
      cryptoRef,
      logErrorRef,
      mountedRef,
      onDeviceRemovedRef,
      queueRef,
      retryBaseDelayMsRef,
      retryTimerRef,
      sessionTargetRef,
      signerRef,
      signingFingerprintRef,
      stateRef,
      suspendedRef,
      syncStartedClientRef,
    }),
    [],
  );
}

/**
 * Drives the Rust engine's live sync lifecycle (`syncStart`, `syncSetSession`,
 * `syncInstallCredentials`, `syncLogout`) and forwards `onSyncError` /
 * `onSyncTrace` push events when running in `"rust-engine"` mode.
 */
export function useEngineLiveSync(input: UseEngineLiveSyncInput): void {
  const { enabled, engineClient, log, logError, subscribeHostConnection } =
    input;
  const { signer, target } = useDerivedLiveSyncInputs(input);
  const logRef = useRef(log);
  logRef.current = log;
  const runnerRefs = useLiveSyncRunnerRefs({
    crypto: input.crypto,
    logError,
    onDeviceRemoved: () => input.onDeviceRemoved?.(),
    signer,
    signingFingerprint: input.signingFingerprint,
    startRetryBaseDelayMs: input.startRetryBaseDelayMs,
  });

  useEffect(() => {
    if (!enabled || !engineClient) return undefined;
    const unsubscribeError = engineClient.onSyncError((message) => {
      runnerRefs.logErrorRef.current(`Rust engine sync error: ${message}`);
    });
    const unsubscribeTrace = engineClient.onSyncTrace?.((message) => {
      logRef.current?.(message);
    });
    const unsubscribeRestart = engineClient.onEngineRestart?.(() => {
      logRef.current?.(
        "The database engine was replaced: starting sync again.",
      );
      restartLiveSync(runnerRefs);
    });
    return () => {
      unsubscribeError();
      unsubscribeTrace?.();
      unsubscribeRestart?.();
    };
  }, [enabled, engineClient, runnerRefs]);

  useEffect(() => {
    // Subscribed even while sync is off, so a resume is never missed.
    if (!subscribeHostConnection) return undefined;
    const unsubscribe = subscribeHostConnection((event) => {
      logRef.current?.(`HostConnection: event=${event}`);
      handleHostConnectionEvent(runnerRefs, event);
    });
    return () => {
      unsubscribe();
      runnerRefs.suspendedRef.current = false;
    };
  }, [subscribeHostConnection, runnerRefs]);

  useEffect(() => {
    runnerRefs.mountedRef.current = true;
    return () => {
      runnerRefs.mountedRef.current = false;
      clearPendingRetryTimer(runnerRefs);
      const client = runnerRefs.activeClientRef.current;
      if (
        client &&
        runnerRefs.syncStartedClientRef.current === client &&
        runnerRefs.stateRef.current.status !== "stopped"
      ) {
        runnerRefs.syncStartedClientRef.current = null;
        runnerRefs.stateRef.current = {
          generation: runnerRefs.stateRef.current.generation + 1,
          status: "stopped",
        };
        void client
          .dispatch({ method: "syncLogout", revokeSession: false })
          .catch(() => undefined);
      }
    };
  }, [runnerRefs]);

  useEffect(() => {
    if (runnerRefs.activeClientRef.current !== engineClient) {
      clearPendingRetryTimer(runnerRefs);
      runnerRefs.activeClientRef.current = engineClient;
      runnerRefs.syncStartedClientRef.current = null;
      runnerRefs.stateRef.current = transitionEngineLiveSyncState(
        runnerRefs.stateRef.current,
        { type: "client-changed" },
      ).state;
    }
    runnerRefs.sessionTargetRef.current = target;
    applyLiveSyncInputs(runnerRefs);
  }, [engineClient, runnerRefs, target]);
}
