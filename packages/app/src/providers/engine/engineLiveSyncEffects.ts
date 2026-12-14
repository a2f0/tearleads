import type { EngineClient } from "@tearleads/client-sdk";
import type { MutableRefObject } from "react";
import {
  buildSyncCredentialsPayload,
  type LiveSyncSigner,
} from "./engineLiveSyncCredentials";
import type {
  EngineLiveSyncEffect,
  EngineLiveSyncEvent,
  EngineLiveSyncState,
} from "./engineLiveSyncMachine";
import { enqueueClientWorkflow } from "./engineRemoteWorkflow";

export interface LiveSyncRunnerRefs {
  readonly activeClientRef: MutableRefObject<EngineClient | null>;
  readonly encryptionKeysRef: MutableRefObject<ReadonlyArray<Uint8Array>>;
  readonly logErrorRef: MutableRefObject<
    (message: string | Error, cause?: unknown) => void
  >;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly queueRef: MutableRefObject<Promise<void>>;
  readonly retryBaseDelayMsRef: MutableRefObject<number>;
  readonly retryTimerRef: MutableRefObject<ReturnType<
    typeof setTimeout
  > | null>;
  readonly signerRef: MutableRefObject<LiveSyncSigner | null>;
  readonly stateRef: MutableRefObject<EngineLiveSyncState>;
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
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  refs.syncStartedClientRef.current = client;
  try {
    const started = await enqueueClientWorkflow(client, async () => {
      if (!isRunnerActiveFor(refs, client, effect.generation)) return false;
      await client.dispatch({
        config: {
          apiOrigin: effect.target.apiOrigin,
          appKind: effect.target.appKind,
          deviceId: effect.target.deviceId,
          userId: effect.target.userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session: {
          issuedAtMs: Date.now(),
          token: effect.target.authToken,
          userId: effect.target.userId,
        },
      });
      return true;
    });
    if (started && isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        generation: effect.generation,
        type: "start-succeeded",
      });
    }
  } catch (error: unknown) {
    if (refs.syncStartedClientRef.current === client) {
      refs.syncStartedClientRef.current = null;
    }
    logNonTeardownSyncError(refs, "Failed to start Rust engine sync", error);
    if (isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        baseRetryDelayMs: refs.retryBaseDelayMsRef.current,
        generation: effect.generation,
        type: "start-failed",
      });
    }
  }
}

async function runInstallCredentialsEffect(
  client: EngineClient,
  effect: Extract<
    EngineLiveSyncEffect,
    { readonly type: "install-credentials" }
  >,
  refs: LiveSyncRunnerRefs,
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  const currentSigner = refs.signerRef.current;
  const credsFp = effect.target.credentialsFingerprint;
  if (
    !currentSigner ||
    currentSigner.deviceId !== effect.target.deviceId ||
    credsFp === null
  ) {
    return;
  }
  try {
    const credentials = await buildSyncCredentialsPayload({
      encryptionKeys: refs.encryptionKeysRef.current,
      organizationId: effect.target.organizationId,
      signer: currentSigner,
      userId: effect.target.userId,
    });
    if (!isRunnerActiveFor(refs, client, effect.generation)) {
      return;
    }
    await client.dispatch({ credentials, method: "syncInstallCredentials" });
  } catch (error: unknown) {
    logNonTeardownSyncError(
      refs,
      "Failed to install Rust engine sync credentials",
      error,
    );
    if (isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        credentialsFingerprint: credsFp,
        generation: effect.generation,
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
 * Forces a fresh realtime WebSocket connection on host connection-refresh
 * events (e.g., mobile resume from background or network handoff) by toggling
 * the Rust engine's online state inside the client workflow queue so any
 * in-flight remote mutation completes first.
 */
export async function runLiveSyncConnectionRefresh(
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

export async function runLiveSyncEffect(
  client: EngineClient,
  effect: EngineLiveSyncEffect,
  refs: LiveSyncRunnerRefs,
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  const requiredGen = effect.type === "logout" ? undefined : effect.generation;
  if (!isRunnerActiveFor(refs, client, requiredGen)) {
    return;
  }
  switch (effect.type) {
    case "start":
      await runStartEffect(client, effect, refs, dispatchAndRun);
      return;
    case "schedule-retry":
      clearPendingRetryTimer(refs);
      refs.retryTimerRef.current = setTimeout(() => {
        refs.retryTimerRef.current = null;
        if (isRunnerActiveFor(refs, client, effect.generation)) {
          dispatchAndRun(client, {
            generation: effect.generation,
            type: "retry-start",
          });
        }
      }, effect.delayMs);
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
      await runInstallCredentialsEffect(client, effect, refs, dispatchAndRun);
      return;
    case "set-online":
      try {
        await client.dispatch({
          method: "syncSetOnline",
          online: effect.online,
        });
      } catch (error: unknown) {
        logNonTeardownSyncError(
          refs,
          "Failed to update Rust engine sync online state",
          error,
        );
      }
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
