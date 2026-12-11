import type { EngineClient } from "@tearleads/client-sdk";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import type { MutableRefObject } from "react";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import { resolveAppRuntimeEngineKeys } from "./appRuntimeEngineKeys";
import type { AppRuntimeEvent } from "./appRuntimeMachine";
import type { EngineHostContextValue } from "./EngineProvider";

export type AsyncRuntimeStep = (
  client: EngineClient,
  signal: AbortSignal,
) => Promise<void>;

export interface BridgeDynamicRefs {
  readonly bootstrapSystem: MutableRefObject<AsyncRuntimeStep | undefined>;
  readonly createLocalKeyring: MutableRefObject<
    LocalKeyringFactory | undefined
  >;
  readonly engineHost: MutableRefObject<EngineHostContextValue | null>;
  readonly localIdentityNamespace: MutableRefObject<string | null>;
  readonly logError: MutableRefObject<
    (message: string | Error, cause?: unknown) => void
  >;
  readonly persistence: MutableRefObject<DatabasePersistenceMode>;
  readonly restoreSession: MutableRefObject<AsyncRuntimeStep | undefined>;
  readonly signingFingerprint: MutableRefObject<string | null>;
}

function scopeKeyForIdentity(
  namespace: string | null,
  signingFingerprint: string,
): string {
  return namespace ? `${namespace}:${signingFingerprint}` : signingFingerprint;
}

async function openEngineForGeneration(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly fingerprint: string;
  readonly generation: number;
  readonly host: EngineHostContextValue;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
}): Promise<void> {
  const { dispatch, fingerprint, generation, host, isCurrent, refs } = params;
  const dbName = sqliteDbNameForSigningFingerprint(fingerprint);
  const scopeKey = scopeKeyForIdentity(
    refs.localIdentityNamespace.current,
    fingerprint,
  );
  const activePersistence = refs.persistence.current;
  let blobKey: Uint8Array | null = null;
  try {
    const keys = await resolveAppRuntimeEngineKeys({
      createLocalKeyring: refs.createLocalKeyring.current,
      persistence: activePersistence,
      scopeKey,
    });
    blobKey = keys.blobKey;
    if (!isCurrent()) {
      return;
    }
    await host.open({
      blobKey,
      dbName,
      key: keys.key,
      persistence: activePersistence,
      scopeKey,
    });
    if (isCurrent()) {
      dispatch({ generation, type: "engine-opened" });
    }
  } catch (error: unknown) {
    if (!isCurrent()) {
      return;
    }
    refs.logError.current("Failed to open Rust engine", error);
    dispatch({
      error: unknownErrorMessage(error),
      generation,
      type: "engine-open-failed",
    });
  } finally {
    blobKey?.fill(0);
  }
}

function runCustomStepForGeneration(params: {
  readonly client: EngineClient;
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly failureLog: string;
  readonly failureType: "bootstrap-failed" | "session-restore-failed";
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly signal: AbortSignal;
  readonly step: AsyncRuntimeStep;
  readonly successType: "bootstrap-completed" | "session-restored";
}): void {
  const {
    client,
    dispatch,
    failureLog,
    failureType,
    generation,
    isCurrent,
    logError,
    signal,
    step,
    successType,
  } = params;
  void step(client, signal).then(
    () => {
      if (isCurrent()) {
        dispatch({ generation, type: successType });
      }
    },
    (error: unknown) => {
      if (!isCurrent()) {
        return;
      }
      logError(failureLog, error);
      dispatch({
        error: unknownErrorMessage(error),
        generation,
        type: failureType,
      });
    },
  );
}

export function startOpeningEnginePhase(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
}): boolean {
  const { dispatch, generation, isCurrent, refs } = params;
  const fingerprint = refs.signingFingerprint.current;
  if (!fingerprint) {
    dispatch({ type: "identity-cleared" });
    return false;
  }
  const host = refs.engineHost.current;
  if (!host?.available) {
    dispatch({
      error: "Rust engine client is unavailable in this host configuration.",
      generation,
      type: "engine-open-failed",
    });
    return false;
  }
  void openEngineForGeneration({
    dispatch,
    fingerprint,
    generation,
    host,
    isCurrent,
    refs,
  });
  return true;
}

export function startCustomPhaseEffect(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly generation: number;
  readonly isCurrent: () => boolean;
  readonly refs: BridgeDynamicRefs;
  readonly signal: AbortSignal;
  readonly status: "bootstrapping" | "restoring_session";
}): boolean {
  const { dispatch, generation, isCurrent, refs, signal, status } = params;
  const step =
    status === "restoring_session"
      ? refs.restoreSession.current
      : refs.bootstrapSystem.current;
  const client = refs.engineHost.current?.client ?? null;
  if (!step || !client) {
    return false;
  }
  runCustomStepForGeneration({
    client,
    dispatch,
    failureLog:
      status === "restoring_session"
        ? "Failed to restore runtime session"
        : "Failed to bootstrap Rust engine",
    failureType:
      status === "restoring_session"
        ? "session-restore-failed"
        : "bootstrap-failed",
    generation,
    isCurrent,
    logError: refs.logError.current,
    signal,
    step,
    successType:
      status === "restoring_session"
        ? "session-restored"
        : "bootstrap-completed",
  });
  return true;
}
