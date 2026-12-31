import {
  type DatabaseStatus,
  rotateRuntimePeerSeed,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import type { EngineHostSnapshot } from "../engine/engineProviderTeardown";
import type { EngineHostContextValue } from "../engine/engineProviderTypes";
import { peerSeedScopeForNamespace } from "../engine/runtime/appRuntimeEngineEffects";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useOptionalLogActions } from "../logging/LogProvider";
import { useOptionalTearleads } from "../sdk/TearleadsProvider";
import type { DatabaseContextValue } from "./databaseContext";
import { sqliteDbNameForSigningFingerprint } from "./sqliteDbName";
import { useReleaseEngineOnPageHide } from "./useReleaseRuntimeOnPageHide";
import { useWarnBeforeUnloadWithPendingDocumentWrites } from "./useWarnBeforeUnloadWithPendingDocumentWrites";

function mapRustEngineDatabaseStatus(
  snapshot: EngineHostSnapshot,
): DatabaseStatus {
  const { engineState, lifecycle } = snapshot;
  if (lifecycle.hasLifecycleOwner && lifecycle.runtimeState) {
    switch (lifecycle.runtimeState.status) {
      case "ready": {
        if (engineState.status !== "ready") return "idle";
        if (
          engineState.target &&
          lifecycle.activeDbName &&
          engineState.target.dbName !== lifecycle.activeDbName
        ) {
          return "idle";
        }
        return "ready";
      }
      case "error":
        return "error";
      case "locked":
      case "keyless":
      case "opening_engine":
      case "restoring_session":
      case "bootstrapping":
        return "idle";
    }
  }
  switch (engineState.status) {
    case "ready":
      return "ready";
    case "error":
      return "error";
    case "idle":
    case "opening":
    case "deleting":
      return "idle";
  }
}

function isRustEngineReadyForTarget(
  snapshot: EngineHostSnapshot,
  targetDbName: string,
): boolean {
  if (mapRustEngineDatabaseStatus(snapshot) !== "ready") return false;
  const { engineState, lifecycle } = snapshot;
  if (engineState.status !== "ready") return false;
  if (engineState.target && engineState.target.dbName !== targetDbName) {
    return false;
  }
  return lifecycle.hasLifecycleOwner
    ? lifecycle.activeDbName === targetDbName
    : engineState.target?.dbName === targetDbName;
}

const RUST_ENGINE_READY_TIMEOUT_MS = 30_000;

function isReopenableIdleRuntimeStatus(status: string | undefined): boolean {
  return (
    status === "ready" ||
    status === "restoring_session" ||
    status === "bootstrapping"
  );
}

function evaluateLifecycleRuntimeOutcome(
  runtimeState: EngineHostSnapshot["lifecycle"]["runtimeState"],
  retriedFromGeneration: number | null,
): "pending" | Error {
  if (runtimeState?.status === "locked") {
    return new Error(
      "Local keyring is locked; unlock to open the Rust engine database.",
    );
  }
  if (runtimeState?.status === "keyless") {
    return new Error("No active local identity for the Rust engine database.");
  }
  if (
    runtimeState?.status === "error" &&
    (retriedFromGeneration === null ||
      runtimeState.generation > retriedFromGeneration)
  ) {
    return new Error(runtimeState.error);
  }
  return "pending";
}

function evaluateRustEngineReadinessOutcome(input: {
  readonly current: EngineHostSnapshot;
  readonly mounted: boolean;
  readonly retriedFromGeneration: number | null;
  readonly signingFingerprint: string;
  readonly superseded: boolean;
  readonly targetDbName: string;
  readonly tearleads: Tearleads | null;
}): "pending" | "ready" | Error {
  if (!input.mounted) {
    return new Error("Rust engine database provider unmounted.");
  }
  const identityChanged =
    input.tearleads !== null &&
    input.tearleads.identity.signingFingerprint !== input.signingFingerprint;
  if (input.superseded || identityChanged) {
    return new Error("Rust engine database initialization was superseded.");
  }
  if (isRustEngineReadyForTarget(input.current, input.targetDbName)) {
    return "ready";
  }
  if (input.current.engineState.status === "deleting") {
    return "pending";
  }
  if (input.current.lifecycle.hasLifecycleOwner) {
    return evaluateLifecycleRuntimeOutcome(
      input.current.lifecycle.runtimeState,
      input.retriedFromGeneration,
    );
  }
  return input.current.engineState.status === "error"
    ? new Error(input.current.engineState.error)
    : "pending";
}

function waitForRustEngineIdentityReady(input: {
  readonly engineHost: EngineHostContextValue;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly readinessGeneration: number;
  readonly readinessGenerationRef: MutableRefObject<number>;
  readonly retriedFromGeneration: number | null;
  readonly signingFingerprint: string;
  readonly targetDbName: string;
  readonly tearleads: Tearleads | null;
  readonly unmountRejecters: Set<(error: Error) => void>;
}): Promise<void> {
  const {
    engineHost,
    mountedRef,
    readinessGeneration,
    readinessGenerationRef,
    retriedFromGeneration,
    signingFingerprint,
    targetDbName,
    tearleads,
    unmountRejecters,
  } = input;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribeHost: (() => void) | null = null;
    let unsubscribeIdentity: (() => void) | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let reopenedFromGeneration = retriedFromGeneration;

    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      unsubscribeHost?.();
      unsubscribeIdentity?.();
      unmountRejecters.delete(rejectOnUnmount);
      if (error) reject(error);
      else resolve();
    };
    const rejectOnUnmount = (error: Error) => settle(error);

    const check = () => {
      if (settled) return;
      const current = engineHost.getHostSnapshot();
      if (
        current.lifecycle.hasLifecycleOwner &&
        isReopenableIdleRuntimeStatus(current.lifecycle.runtimeState?.status) &&
        current.engineState.status === "idle" &&
        reopenedFromGeneration !== current.lifecycle.runtimeState?.generation
      ) {
        reopenedFromGeneration =
          current.lifecycle.runtimeState?.generation ?? null;
        engineHost.reopenLifecycle();
        return;
      }
      const outcome = evaluateRustEngineReadinessOutcome({
        current,
        mounted: mountedRef.current,
        retriedFromGeneration,
        signingFingerprint,
        superseded: readinessGenerationRef.current !== readinessGeneration,
        targetDbName,
        tearleads,
      });
      if (outcome === "ready") settle();
      else if (outcome !== "pending") settle(outcome);
    };

    unmountRejecters.add(rejectOnUnmount);
    unsubscribeHost = engineHost.subscribeHostState(check);
    unsubscribeIdentity = tearleads
      ? tearleads.identity.subscribe(check)
      : null;
    timeoutId = setTimeout(() => {
      settle(
        new Error(
          `Timed out waiting for Rust engine database initialization after ${RUST_ENGINE_READY_TIMEOUT_MS}ms.`,
        ),
      );
    }, RUST_ENGINE_READY_TIMEOUT_MS);
    check();
  });
}

function kickOffRustEngineRecovery(
  initial: EngineHostSnapshot,
  engineHost: EngineHostContextValue,
): number | null {
  if (!initial.lifecycle.hasLifecycleOwner) {
    return null;
  }
  const runtimeState = initial.lifecycle.runtimeState;
  if (runtimeState?.status === "error") {
    engineHost.retryLifecycle();
    return runtimeState.generation;
  }
  if (
    isReopenableIdleRuntimeStatus(runtimeState?.status) &&
    initial.engineState.status === "idle" &&
    runtimeState
  ) {
    engineHost.reopenLifecycle();
    return runtimeState.generation;
  }
  return null;
}

function useEnsureRustEngineIdentityReady(
  engineHost: EngineHostContextValue,
  tearleads: Tearleads | null,
) {
  const mountedRef = useRef(true);
  const readinessGenerationRef = useRef(0);
  const readinessTargetDbNameRef = useRef<string | null>(null);
  const unmountRejectersRef = useRef(new Set<(error: Error) => void>());

  useEffect(() => {
    mountedRef.current = true;
    const unmountRejecters = unmountRejectersRef.current;
    return () => {
      mountedRef.current = false;
      readinessGenerationRef.current += 1;
      const error = new Error("Rust engine database provider unmounted.");
      for (const rejectWaiter of Array.from(unmountRejecters)) {
        rejectWaiter(error);
      }
      unmountRejecters.clear();
    };
  }, []);

  return useCallback(
    (signingFingerprint: string): Promise<void> => {
      const initial = engineHost.getHostSnapshot();
      // Identity creation/switch helpers (`localIdentityGeneration.ts:44`,
      // `localIdentitySwitching.ts`) call `ensureIdentityReady(newFp)` before
      // `tearleads.identity.setKeyPairs` publishes `newFp`. Because the Rust
      // engine lifecycle is driven by `useIdentity().signingFingerprint`, it
      // cannot open `newFp` until `setKeyPairs` runs, so pre-transition probes
      // resolve immediately while post-publish callers wait for `migrateSchema`.
      if (
        tearleads !== null &&
        tearleads.identity.signingFingerprint !== signingFingerprint &&
        initial.lifecycle.hasLifecycleOwner
      ) {
        return Promise.resolve();
      }
      const targetDbName =
        sqliteDbNameForSigningFingerprint(signingFingerprint);
      if (readinessTargetDbNameRef.current !== targetDbName) {
        readinessTargetDbNameRef.current = targetDbName;
        readinessGenerationRef.current += 1;
      }
      if (isRustEngineReadyForTarget(initial, targetDbName)) {
        return Promise.resolve();
      }
      if (!mountedRef.current) {
        return Promise.reject(
          new Error("Rust engine database provider unmounted."),
        );
      }
      const retriedFromGeneration = kickOffRustEngineRecovery(
        initial,
        engineHost,
      );
      return waitForRustEngineIdentityReady({
        engineHost,
        mountedRef,
        readinessGeneration: readinessGenerationRef.current,
        readinessGenerationRef,
        retriedFromGeneration,
        signingFingerprint,
        targetDbName,
        tearleads,
        unmountRejecters: unmountRejectersRef.current,
      });
    },
    [engineHost, tearleads],
  );
}

async function purgeRustEngineWorker(
  engineHost: EngineHostContextValue,
  namespace: string | null,
  log: ((message: string) => void) | undefined,
  current: () => boolean,
): Promise<void> {
  if (!current()) return;
  const peerSeedScope = peerSeedScopeForNamespace(namespace);
  const snapshot = engineHost.getHostSnapshot();
  if (snapshot.engineState.status !== "idle") {
    await engineHost.deleteDatabase(current);
    rotateRuntimePeerSeed(peerSeedScope);
    if (current()) {
      log?.("Local database wiped");
      const after = engineHost.getHostSnapshot();
      const afterStatus = after.lifecycle.runtimeState?.status;
      if (
        after.lifecycle.hasLifecycleOwner &&
        after.lifecycle.activeSigningFingerprint !== null &&
        after.engineState.status === "idle" &&
        (isReopenableIdleRuntimeStatus(afterStatus) || afterStatus === "error")
      ) {
        engineHost.reopenLifecycle();
      }
    }
    return;
  }
  // Engine is idle (e.g. locked or closed after `close_engine`), so its
  // active target was cleared; fall back to deleting the active identity's
  // persisted vault directly via the host so forced-logout wipes while
  // locked never leave encrypted data on disk.
  const activeFp = snapshot.lifecycle.activeSigningFingerprint;
  if (activeFp !== null) {
    await engineHost.purgeIdentityDatabase(activeFp);
    rotateRuntimePeerSeed(peerSeedScope);
    if (current()) log?.("Local database wiped");
    return;
  }
  await engineHost.deleteDatabase(current);
  rotateRuntimePeerSeed(peerSeedScope);
  if (current()) {
    log?.("Local database wipe skipped: no active identity database");
  }
}

/**
 * Bridges {@link DatabaseContextValue} onto {@link EngineProvider}, preserving
 * readiness waiting, identity purge, forced-logout wipe, `pagehide`/`pageshow`
 * handle release, and pending-write `beforeunload` warnings for all
 * `useDatabase()` consumers.
 */
export function useRustEngineDatabaseBridge(
  engineHost: EngineHostContextValue,
): DatabaseContextValue {
  const hostConfig = useOptionalAppHostConfig();
  const tearleads = useOptionalTearleads();
  const logActions = useOptionalLogActions();

  useReleaseEngineOnPageHide(
    engineHost,
    hostConfig?.releaseDatabaseOnPageHide ?? true,
  );
  useWarnBeforeUnloadWithPendingDocumentWrites(engineHost.client);

  const ensureIdentityReady = useEnsureRustEngineIdentityReady(
    engineHost,
    tearleads,
  );
  const status = mapRustEngineDatabaseStatus({
    engineState: engineHost.state,
    lifecycle: engineHost.lifecycleSnapshot,
  });
  const id =
    status === "ready"
      ? (engineHost.lifecycleSnapshot.activeDbName ??
        (engineHost.state.status === "ready"
          ? (engineHost.state.target?.dbName ?? null)
          : null))
      : null;

  const clearWorker = useCallback(() => {
    if (
      engineHost.getHostSnapshot().lifecycle.runtimeState?.status === "error"
    ) {
      engineHost.retryLifecycle();
      return;
    }
    void engineHost.close();
  }, [engineHost]);

  const localIdentityNamespace = hostConfig?.localIdentityNamespace ?? null;

  const purgeWorker = useCallback(
    (current: () => boolean = () => true) =>
      purgeRustEngineWorker(
        engineHost,
        localIdentityNamespace,
        logActions?.log,
        current,
      ),
    [engineHost, localIdentityNamespace, logActions],
  );

  const purgeIdentityDatabase = useCallback(
    async (signingFingerprint: string) => {
      await engineHost.purgeIdentityDatabase(signingFingerprint);
      rotateRuntimePeerSeed(peerSeedScopeForNamespace(localIdentityNamespace));
      logActions?.log(`Local identity database wiped: ${signingFingerprint}`);
    },
    [engineHost, localIdentityNamespace, logActions],
  );

  // An open database is not held up by a tab that merely takes over.
  const engineWait =
    engineHost.engineWait === "busy" && status !== "idle"
      ? null
      : engineHost.engineWait;

  return useMemo<DatabaseContextValue>(
    () => ({
      clearWorker,
      client: null,
      ensureIdentityReady,
      id,
      purgeIdentityDatabase,
      purgeWorker,
      rustEngineBacked: true,
      status,
      engineWait,
    }),
    [
      clearWorker,
      engineWait,
      ensureIdentityReady,
      id,
      purgeIdentityDatabase,
      purgeWorker,
      status,
    ],
  );
}
