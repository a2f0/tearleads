import type { EngineClient } from "@tearleads/client-sdk";
import type {
  EngineLiveSyncEffect,
  EngineLiveSyncEvent,
  EngineLiveSyncState,
  EngineLiveSyncTarget,
} from "@tearleads/client-sdk/engine-workflows";
import {
  buildSyncCredentialsPayload,
  credentialsUsesOpenRootIdentity,
  type EngineLiveSyncSessionTarget,
  enqueueClientWorkflow,
  ensureEngineRootIdentity,
  isDeviceRemovedError,
  isLiveSyncRetryPending,
  isSameRootIdentityKeys,
  type LiveSyncSigner,
  resolveLiveSyncCallerKeys,
  retryOnceOnStaleEngineRootIdentity,
  runEngineSyncStart,
  transitionEngineLiveSyncState,
} from "@tearleads/client-sdk/engine-workflows";
import type { MutableRefObject } from "react";
import type { HostConnectionEvent } from "../../../host/AppHostConfig";
import type { RuntimeSnapshot } from "../../sdk/TearleadsProvider";

export interface LiveSyncRunnerRefs {
  readonly activeClientRef: MutableRefObject<EngineClient | null>;
  readonly cryptoRef: MutableRefObject<RuntimeSnapshot["crypto"] | null>;
  readonly logErrorRef: MutableRefObject<
    (message: string | Error, cause?: unknown) => void
  >;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly onDeviceRemovedRef: MutableRefObject<() => void>;
  readonly queueRef: MutableRefObject<Promise<void>>;
  readonly retryBaseDelayMsRef: MutableRefObject<number>;
  readonly retryTimerRef: MutableRefObject<ReturnType<
    typeof setTimeout
  > | null>;
  readonly signerRef: MutableRefObject<LiveSyncSigner | null>;
  readonly signingFingerprintRef: MutableRefObject<string | null>;
  /** The session last asked for, before `suspendedRef` is applied. */
  readonly sessionTargetRef: MutableRefObject<EngineLiveSyncSessionTarget | null>;
  readonly stateRef: MutableRefObject<EngineLiveSyncState>;
  /** The host app is in the background. */
  readonly suspendedRef: MutableRefObject<boolean>;
  readonly syncStartedClientRef: MutableRefObject<EngineClient | null>;
}

export function clearPendingRetryTimer(refs: LiveSyncRunnerRefs): void {
  if (refs.retryTimerRef.current !== null) {
    clearTimeout(refs.retryTimerRef.current);
    refs.retryTimerRef.current = null;
  }
}

function isEngineTeardownError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "EngineClient is closed." ||
    error.message === "EngineClient is deleting database."
  );
}

function logNonTeardownSyncError(
  refs: LiveSyncRunnerRefs,
  message: string,
  error: unknown,
): void {
  if (!isEngineTeardownError(error)) {
    refs.logErrorRef.current(message, error);
  }
}

function isRunnerActiveFor(
  refs: LiveSyncRunnerRefs,
  client: EngineClient,
  generation?: number,
): boolean {
  if (!refs.mountedRef.current || refs.activeClientRef.current !== client) {
    return false;
  }
  return (
    generation === undefined || refs.stateRef.current.generation === generation
  );
}

async function runStartEffect(
  client: EngineClient,
  effect: Extract<EngineLiveSyncEffect, { readonly type: "start" }>,
  refs: LiveSyncRunnerRefs,
): Promise<void> {
  refs.syncStartedClientRef.current = client;
  let online = false;
  try {
    const started = await runEngineSyncStart(client, async () => {
      if (!isRunnerActiveFor(refs, client, effect.generation)) return false;
      // The network may have gone while this start waited for its turn.
      const now = currentTarget(refs);
      online = now?.online === true && !now.suspended;
      const { apiOrigin, appKind, authToken, deviceId, userId } = effect.target;
      const manifest = effect.target.transparencyTrustManifestJson;
      await client.dispatch({
        config: {
          apiOrigin,
          appKind,
          deviceId,
          ...(manifest ? { transparencyTrustManifestJson: manifest } : {}),
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        // Said also if it is online: a read may have started this sync without a network.
        online,
        session: { issuedAtMs: Date.now(), token: authToken, userId },
      });
      return true;
    });
    if (started && isRunnerActiveFor(refs, client)) {
      dispatchLiveSyncEvent(client, refs, {
        generation: effect.generation,
        online,
        type: "start-succeeded",
      });
    }
  } catch (error: unknown) {
    if (refs.syncStartedClientRef.current === client) {
      refs.syncStartedClientRef.current = null;
    }
    logNonTeardownSyncError(refs, "Failed to start Rust engine sync", error);
    if (isRunnerActiveFor(refs, client)) {
      dispatchLiveSyncEvent(client, refs, {
        baseRetryDelayMs: refs.retryBaseDelayMsRef.current,
        generation: effect.generation,
        type: "start-failed",
      });
    }
  }
}

async function ensureLiveSyncOpenRootIdentity(
  client: EngineClient,
  capturedCrypto: RuntimeSnapshot["crypto"] | null,
  capturedSigningFp: string | null,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!capturedCrypto) {
    throw new Error(
      "Open root identity keys are unavailable for sync credentials.",
    );
  }
  const opened = await ensureEngineRootIdentity(
    client,
    {
      encapsulationKeyPair: capturedCrypto.encapsulationKeyPair ?? null,
      signingFingerprint:
        capturedCrypto.signingFingerprint ?? capturedSigningFp,
      signingKeyPair: capturedCrypto.signingKeyPair ?? null,
    },
    isCurrent,
  );
  if (!isCurrent()) return false;
  if (!opened) {
    throw new Error(
      "Open root identity keys are unavailable for sync credentials.",
    );
  }
  return true;
}

async function dispatchSyncInstallCredentials(input: {
  readonly capturedCrypto: RuntimeSnapshot["crypto"] | null;
  readonly capturedSigningFp: string | null;
  readonly client: EngineClient;
  readonly credentials: Awaited<ReturnType<typeof buildSyncCredentialsPayload>>;
  readonly isCurrent: () => boolean;
}): Promise<void> {
  const { capturedCrypto, capturedSigningFp, client, credentials, isCurrent } =
    input;
  const usesOpenRoot = credentialsUsesOpenRootIdentity(credentials);
  const dispatchInstall = async () => {
    if (!isCurrent()) return;
    if (usesOpenRoot) {
      const ready = await ensureLiveSyncOpenRootIdentity(
        client,
        capturedCrypto,
        capturedSigningFp,
        isCurrent,
      );
      if (!ready) return;
    }
    await client.dispatch({ credentials, method: "syncInstallCredentials" });
  };
  if (usesOpenRoot) {
    await retryOnceOnStaleEngineRootIdentity(
      client,
      dispatchInstall,
      isCurrent,
    );
  } else {
    await dispatchInstall();
  }
}

async function runInstallCredentialsEffect(
  client: EngineClient,
  effect: Extract<
    EngineLiveSyncEffect,
    { readonly type: "install-credentials" }
  >,
  refs: LiveSyncRunnerRefs,
): Promise<void> {
  const currentSigner = refs.signerRef.current;
  const capturedCrypto = refs.cryptoRef.current;
  const capturedSigningFp = refs.signingFingerprintRef.current;
  const credsFp = effect.target.credentialsFingerprint;
  if (
    !currentSigner ||
    currentSigner.deviceId !== effect.target.deviceId ||
    credsFp === null
  ) {
    return;
  }
  const isCurrent = () =>
    isRunnerActiveFor(refs, client, effect.generation) &&
    isSameRootIdentityKeys(
      capturedCrypto,
      refs.cryptoRef.current,
      capturedSigningFp,
      refs.signingFingerprintRef.current,
    );
  try {
    const callerKeys = resolveLiveSyncCallerKeys(
      capturedCrypto,
      capturedSigningFp,
    );
    const credentials = await buildSyncCredentialsPayload({
      encryptionKeys: callerKeys.extraEncryptionKeys,
      openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
      organizationId: effect.target.organizationId,
      signer: currentSigner,
      userId: effect.target.userId,
    });
    if (!isCurrent()) return;
    await dispatchSyncInstallCredentials({
      capturedCrypto,
      capturedSigningFp,
      client,
      credentials,
      isCurrent,
    });
  } catch (error: unknown) {
    if (!isCurrent()) {
      return;
    }
    logNonTeardownSyncError(
      refs,
      "Failed to install Rust engine sync credentials",
      error,
    );
    if (isRunnerActiveFor(refs, client)) {
      dispatchLiveSyncEvent(client, refs, {
        baseRetryDelayMs: refs.retryBaseDelayMsRef.current,
        credentialsFingerprint: credsFp,
        generation: effect.generation,
        isDeviceRemoved: isDeviceRemovedError(error),
        type: "credentials-install-failed",
      });
    }
  }
}

function isRunningOnlineFor(
  refs: LiveSyncRunnerRefs,
  client: EngineClient,
): boolean {
  const current = refs.stateRef.current;
  return (
    isRunnerActiveFor(refs, client) &&
    current.status === "active" &&
    current.online
  );
}

/**
 * Forces a fresh realtime WebSocket connection, for example after a network
 * handoff, by toggling the Rust engine's online state inside the client
 * workflow queue so any in-flight remote mutation completes first.
 */
async function runLiveSyncConnectionRefresh(
  client: EngineClient,
  refs: LiveSyncRunnerRefs,
): Promise<void> {
  if (!isRunningOnlineFor(refs, client)) {
    return;
  }
  try {
    await enqueueClientWorkflow(client, async () => {
      if (!isRunningOnlineFor(refs, client)) {
        return;
      }
      await client.dispatch({ method: "syncSetOnline", online: false });
      if (!isRunningOnlineFor(refs, client)) {
        return;
      }
      await client.dispatch({ method: "syncSetOnline", online: true });
    });
  } catch (error: unknown) {
    logNonTeardownSyncError(
      refs,
      "Failed to refresh Rust engine sync connection",
      error,
    );
  }
}

async function runSetOnlineEffect(
  client: EngineClient,
  effect: Extract<EngineLiveSyncEffect, { readonly type: "set-online" }>,
  refs: LiveSyncRunnerRefs,
): Promise<void> {
  const setOnline = async () => {
    if (!isRunnerActiveFor(refs, client, effect.generation)) return;
    await client.dispatch({ method: "syncSetOnline", online: effect.online });
  };
  try {
    await (effect.afterWorkflows
      ? enqueueClientWorkflow(client, setOnline)
      : setOnline());
  } catch (error: unknown) {
    logNonTeardownSyncError(
      refs,
      "Failed to update Rust engine sync online state",
      error,
    );
  }
}

/** Calls `onDue` after `delayMs`, unless the runner moved on by then. */
function scheduleRetry(
  client: EngineClient,
  refs: LiveSyncRunnerRefs,
  effect: { readonly delayMs: number; readonly generation: number },
  onDue: () => void,
): void {
  clearPendingRetryTimer(refs);
  refs.retryTimerRef.current = setTimeout(() => {
    refs.retryTimerRef.current = null;
    if (isRunnerActiveFor(refs, client, effect.generation)) onDue();
  }, effect.delayMs);
}

/** What sync should run for now, or null for nothing. */
function currentTarget(refs: LiveSyncRunnerRefs): EngineLiveSyncTarget | null {
  const session = refs.sessionTargetRef.current;
  return session && { ...session, suspended: refs.suspendedRef.current };
}

async function runLiveSyncEffect(
  client: EngineClient,
  effect: EngineLiveSyncEffect,
  refs: LiveSyncRunnerRefs,
): Promise<void> {
  const requiredGen = effect.type === "logout" ? undefined : effect.generation;
  if (!isRunnerActiveFor(refs, client, requiredGen)) {
    return;
  }
  switch (effect.type) {
    case "start":
      await runStartEffect(client, effect, refs);
      return;
    case "schedule-retry":
      scheduleRetry(client, refs, effect, () =>
        dispatchLiveSyncEvent(client, refs, {
          generation: effect.generation,
          type: "retry-start",
        }),
      );
      return;
    case "schedule-credentials-retry":
      scheduleRetry(client, refs, effect, () =>
        dispatchLiveSyncEvent(client, refs, {
          credentialsFingerprint: effect.credentialsFingerprint,
          generation: effect.generation,
          target: currentTarget(refs),
          type: "credentials-retry-due",
        }),
      );
      return;
    case "report-device-removed":
      refs.onDeviceRemovedRef.current();
      return;
    case "set-session":
      try {
        await client.dispatch({
          method: "syncSetSession",
          session: {
            issuedAtMs: Date.now(),
            token: effect.target.authToken,
            userId: effect.target.userId,
          },
        });
      } catch (error: unknown) {
        logNonTeardownSyncError(
          refs,
          "Failed to update Rust engine sync session",
          error,
        );
      }
      return;
    case "install-credentials":
      await runInstallCredentialsEffect(client, effect, refs);
      return;
    case "set-online":
      await runSetOnlineEffect(client, effect, refs);
      return;
    case "logout":
      if (refs.syncStartedClientRef.current !== client) return;
      refs.syncStartedClientRef.current = null;
      try {
        await client.dispatch({ method: "syncLogout", revokeSession: false });
      } catch (error: unknown) {
        logNonTeardownSyncError(refs, "Failed to stop Rust engine sync", error);
      }
  }
}

function enqueueLiveSyncWork(
  refs: LiveSyncRunnerRefs,
  work: () => Promise<void>,
): void {
  refs.queueRef.current = refs.queueRef.current.then(work).catch(() => {});
}

/** Moves the live sync state machine and queues the effects it asks for. */
function dispatchLiveSyncEvent(
  client: EngineClient,
  refs: LiveSyncRunnerRefs,
  event: EngineLiveSyncEvent,
): ReadonlyArray<EngineLiveSyncEffect> {
  const { effects, state } = transitionEngineLiveSyncState(
    refs.stateRef.current,
    event,
  );
  if (!isLiveSyncRetryPending(state)) {
    clearPendingRetryTimer(refs);
  }
  refs.stateRef.current = state;
  for (const effect of effects) {
    enqueueLiveSyncWork(refs, () => runLiveSyncEffect(client, effect, refs));
  }
  return effects;
}

/** Drives the active engine towards the session asked for and the host's state. */
export function applyLiveSyncInputs(
  refs: LiveSyncRunnerRefs,
): ReadonlyArray<EngineLiveSyncEffect> {
  const client = refs.activeClientRef.current;
  if (!client) return [];
  return dispatchLiveSyncEvent(client, refs, {
    target: currentTarget(refs),
    type: "inputs-changed",
  });
}

/** Starts sync again, with the sign-in data, in an engine that has neither. */
export function restartLiveSync(refs: LiveSyncRunnerRefs): void {
  const client = refs.activeClientRef.current;
  if (!client) return;
  refs.syncStartedClientRef.current = null;
  dispatchLiveSyncEvent(client, refs, { type: "engine-restarted" });
  applyLiveSyncInputs(refs);
}

/**
 * Handles a native connection boundary as it arrives instead of on the next
 * render: the OS can freeze the app moments after it reports `suspended`.
 */
export function handleHostConnectionEvent(
  refs: LiveSyncRunnerRefs,
  event: HostConnectionEvent,
): void {
  if (event !== "path-changed") {
    refs.suspendedRef.current = event === "suspended";
    const effects = applyLiveSyncInputs(refs);
    // Sync pausing, resuming, or starting already replaces the connection. A
    // start still in flight has no effects here: it may have connected before
    // the suspension, so it is refreshed like any other.
    if (event === "suspended" || effects.length > 0) return;
  }
  const client = refs.activeClientRef.current;
  if (client) {
    enqueueLiveSyncWork(refs, () => runLiveSyncConnectionRefresh(client, refs));
  }
}
