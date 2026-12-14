import { DOCUMENTS_APP_KIND, type EngineClient } from "@tearleads/client-sdk";
import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import { useEffect, useMemo, useRef } from "react";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import {
  computeCredentialsFingerprint,
  type LiveSyncSigner,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveSignerDeviceId,
  resolveSignerMaterial,
} from "./engineLiveSyncCredentials";
import {
  clearPendingRetryTimer,
  type LiveSyncRunnerRefs,
  runLiveSyncEffect,
} from "./engineLiveSyncEffects";
import {
  DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS,
  type EngineLiveSyncEvent,
  type EngineLiveSyncState,
  type EngineLiveSyncTarget,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  transitionEngineLiveSyncState,
} from "./engineLiveSyncMachine";
import { useEngineDeviceEnrollment } from "./useEngineDeviceEnrollment";

export { resolveCanonicalApiOrigin };

export interface UseEngineLiveSyncInput {
  readonly apiBaseUrl: string;
  readonly authToken: string | null;
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly signingFingerprint: string | null;
  readonly startRetryBaseDelayMs?: number | undefined;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}

function buildLiveSyncTarget(params: {
  readonly apiOrigin: string | null;
  readonly authToken: string | null;
  readonly credentialsFingerprint: string | null;
  readonly deviceId: string | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}): EngineLiveSyncTarget | null {
  if (
    !params.enabled ||
    !params.engineClient ||
    !params.isAuthenticated ||
    !params.authToken ||
    !params.userId ||
    !params.organizationId ||
    !params.syncEnabled ||
    !params.apiOrigin ||
    !params.deviceId
  ) {
    return null;
  }
  return {
    apiOrigin: params.apiOrigin,
    appKind: DOCUMENTS_APP_KIND,
    authToken: params.authToken,
    credentialsFingerprint: params.credentialsFingerprint,
    deviceId: params.deviceId,
    online: params.online,
    organizationId: params.organizationId,
    userId: params.userId,
  };
}

function resolveLiveSyncSigner(
  enrolledDevice: EngineDeviceEnrollmentSummary | null,
  crypto: RuntimeSnapshot["crypto"] | null,
  signingFingerprint: string | null,
): LiveSyncSigner | null {
  if (enrolledDevice) {
    return {
      deviceId: enrolledDevice.deviceId,
      keyTag: `enrolled:${enrolledDevice.deviceId}:${enrolledDevice.chainVersion}:${enrolledDevice.chainStateHash}:${enrolledDevice.keyEpochCount ?? 0}`,
      mode: "enrolled",
    };
  }
  const explicit = resolveSignerMaterial(crypto, signingFingerprint);
  return explicit ? { ...explicit, mode: "explicit" } : null;
}

function useDerivedLiveSyncInputs(input: UseEngineLiveSyncInput) {
  const { crypto, signingFingerprint, userId, organizationId } = input;
  const enrollmentCheckEnabled = Boolean(
    input.enabled && input.engineClient && input.isAuthenticated && userId,
  );
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    apiBaseUrl: input.apiBaseUrl,
    enabled: enrollmentCheckEnabled,
    engineClient: input.engineClient,
    userId,
  });
  const enrolledDevice = enrollment?.status === "enrolled" ? enrollment : null;
  const signer = useMemo<LiveSyncSigner | null>(
    () => resolveLiveSyncSigner(enrolledDevice, crypto, signingFingerprint),
    [crypto, enrolledDevice, signingFingerprint],
  );
  const encryptionKeys = useMemo(
    () => resolveEncryptionSecretKeys(crypto),
    [crypto],
  );
  const apiOrigin = useMemo(
    () => resolveCanonicalApiOrigin(input.apiBaseUrl),
    [input.apiBaseUrl],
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
            organizationId,
            signer,
            userId,
          })
        : null,
    [encryptionKeys, organizationId, signer, userId],
  );
  const target = useMemo(
    () =>
      enrollmentCheckEnabled && !enrollmentLoaded
        ? null
        : buildLiveSyncTarget({
            apiOrigin,
            authToken: input.authToken,
            credentialsFingerprint,
            deviceId,
            enabled: input.enabled,
            engineClient: input.engineClient,
            isAuthenticated: input.isAuthenticated,
            online: input.online,
            organizationId,
            syncEnabled: input.syncEnabled,
            userId,
          }),
    [
      apiOrigin,
      credentialsFingerprint,
      deviceId,
      enrollmentCheckEnabled,
      enrollmentLoaded,
      input.authToken,
      input.enabled,
      input.engineClient,
      input.isAuthenticated,
      input.online,
      input.syncEnabled,
      organizationId,
      userId,
    ],
  );

  return { encryptionKeys, signer, target };
}

function useLiveSyncRunnerRefs(input: {
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly signer: LiveSyncSigner | null;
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
  const encryptionKeysRef = useRef(input.encryptionKeys);
  encryptionKeysRef.current = input.encryptionKeys;
  const logErrorRef = useRef(input.logError);
  logErrorRef.current = input.logError;
  return useMemo<LiveSyncRunnerRefs>(
    () => ({
      activeClientRef,
      encryptionKeysRef,
      logErrorRef,
      mountedRef,
      queueRef,
      retryBaseDelayMsRef,
      retryTimerRef,
      signerRef,
      stateRef,
      syncStartedClientRef,
    }),
    [],
  );
}

/**
 * Drives the Rust engine's live sync lifecycle (`syncStart`, `syncSetSession`,
 * `syncInstallCredentials`, `syncLogout`) and forwards `onSyncError` push
 * events to `logError` when running in `"rust-engine"` mode.
 */
export function useEngineLiveSync(input: UseEngineLiveSyncInput): void {
  const { enabled, engineClient, logError } = input;
  const { encryptionKeys, signer, target } = useDerivedLiveSyncInputs(input);
  const runnerRefs = useLiveSyncRunnerRefs({
    encryptionKeys,
    logError,
    signer,
    startRetryBaseDelayMs: input.startRetryBaseDelayMs,
  });

  useEffect(() => {
    if (!enabled || !engineClient) return undefined;
    return engineClient.onSyncError((message) => {
      runnerRefs.logErrorRef.current(`Rust engine sync error: ${message}`);
    });
  }, [enabled, engineClient, runnerRefs]);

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
    const dispatchAndRun = (
      client: EngineClient,
      event: EngineLiveSyncEvent,
    ): void => {
      const next = transitionEngineLiveSyncState(
        runnerRefs.stateRef.current,
        event,
      );
      if (next.state.status !== "retrying") {
        clearPendingRetryTimer(runnerRefs);
      }
      runnerRefs.stateRef.current = next.state;
      for (const effect of next.effects) {
        const op = runnerRefs.queueRef.current.then(() =>
          runLiveSyncEffect(client, effect, runnerRefs, dispatchAndRun),
        );
        runnerRefs.queueRef.current = op.then(
          () => undefined,
          () => undefined,
        );
      }
    };

    if (runnerRefs.activeClientRef.current !== engineClient) {
      clearPendingRetryTimer(runnerRefs);
      runnerRefs.activeClientRef.current = engineClient;
      runnerRefs.syncStartedClientRef.current = null;
      runnerRefs.stateRef.current = transitionEngineLiveSyncState(
        runnerRefs.stateRef.current,
        { type: "client-changed" },
      ).state;
    }
    if (engineClient) {
      dispatchAndRun(engineClient, { target, type: "inputs-changed" });
    }
  }, [engineClient, runnerRefs, target]);
}
