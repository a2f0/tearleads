import type { EngineClient } from "@tearleads/client-sdk";
import { resolveStoragePersistencePolicy } from "@tearleads/client-sdk/sqlite";
import { type MutableRefObject, useCallback } from "react";
import type {
  AppHostConfig,
  CreateEngineClientFn,
  CreateEngineClientOptions,
} from "../../host/AppHostConfig";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type {
  EngineProviderEvent,
  EngineProviderState,
  EngineProviderTarget,
} from "./engineProviderMachine";
import {
  type EngineLifecycleControls,
  type EngineLifecycleSnapshot,
  type EngineTeardownTracker,
  type PurgeIdentityDatabaseOptions,
  scopeKeyForIdentity,
} from "./engineProviderTeardown";

export interface EngineProviderRefs {
  readonly lifecycleControlsRef: MutableRefObject<EngineLifecycleControls>;
  readonly lifecycleSnapshotRef: MutableRefObject<EngineLifecycleSnapshot>;
  readonly listenersRef: MutableRefObject<Set<() => void>>;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly requestIdRef: MutableRefObject<number>;
  readonly stateRef: MutableRefObject<EngineProviderState>;
  readonly teardownRef: MutableRefObject<EngineTeardownTracker>;
}

type ApplyEngineEvent = (
  event: EngineProviderEvent,
) => ReadonlyArray<EngineClient>;

type DeleteViaHostFn = (
  target: EngineProviderTarget,
  resolveKey?: () => Promise<string | undefined>,
) => Promise<void>;

async function runEngineOpenAttempt(input: {
  readonly applyEvent: ApplyEngineEvent;
  readonly createEngineClient: CreateEngineClientFn;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly openOptions: CreateEngineClientOptions;
  readonly requestId: number;
  readonly requestIdRef: MutableRefObject<number>;
  readonly tracker: EngineTeardownTracker;
}): Promise<EngineClient> {
  const {
    applyEvent,
    createEngineClient,
    mountedRef,
    openOptions,
    requestId,
    requestIdRef,
    tracker,
  } = input;
  const isSuperseded = () =>
    !mountedRef.current || requestIdRef.current !== requestId;
  try {
    const client = await createEngineClient(openOptions);
    if (isSuperseded()) {
      await tracker.closeClientsBestEffort([client]);
      throw new Error("Rust engine open was superseded before completion.");
    }
    const stale = applyEvent({ client, requestId, type: "OPEN_SUCCEEDED" });
    if (stale.length > 0) {
      await tracker.closeClientsBestEffort(stale);
      throw new Error("Rust engine open was superseded before completion.");
    }
    return client;
  } catch (error) {
    applyEvent({
      error: unknownErrorMessage(error),
      requestId,
      type: "OPEN_FAILED",
    });
    throw error;
  }
}

async function deleteActiveReadyClient(input: {
  readonly activeClient: EngineClient;
  readonly activeTarget: EngineProviderTarget | undefined;
  readonly deleteViaHost: (target: EngineProviderTarget) => Promise<void>;
  readonly tracker: EngineTeardownTracker;
}): Promise<void> {
  const { activeClient, activeTarget, deleteViaHost, tracker } = input;
  const deleteActive = activeClient.deleteDatabase;
  if (typeof deleteActive === "function") {
    try {
      await tracker.runWithClosingClient(activeClient, () =>
        deleteActive.call(activeClient),
      );
    } catch (error) {
      await tracker.closeClientsBestEffort([activeClient]);
      throw error;
    }
    return;
  }
  await tracker.closeClientsBestEffort([activeClient]);
  if (activeTarget) {
    await deleteViaHost(activeTarget);
    return;
  }
  throw new Error("Rust engine client does not support deleting the database.");
}

async function performDeleteDatabase(input: {
  readonly applyEvent: ApplyEngineEvent;
  readonly current: (() => boolean) | undefined;
  readonly deleteViaHost: DeleteViaHostFn;
  readonly refs: EngineProviderRefs;
  readonly resolveKey?: (() => Promise<string | undefined>) | undefined;
}): Promise<void> {
  const { applyEvent, current, deleteViaHost, refs, resolveKey } = input;
  if (current && !current()) return;
  const tracker = refs.teardownRef.current;
  const snapshot = refs.stateRef.current;
  if (snapshot.status === "deleting") {
    await (tracker.getPendingTeardown() ?? Promise.resolve());
    return;
  }
  if (snapshot.status === "ready") {
    const requestId = refs.requestIdRef.current + 1;
    refs.requestIdRef.current = requestId;
    applyEvent({
      requestId,
      ...(snapshot.target ? { target: snapshot.target } : {}),
      type: "DELETE_STARTED",
    });
    const operation = deleteActiveReadyClient({
      activeClient: snapshot.client,
      activeTarget: snapshot.target,
      deleteViaHost: (target) => deleteViaHost(target, resolveKey),
      tracker,
    }).finally(() => {
      applyEvent({ requestId, type: "DELETE_FINISHED" });
    });
    await tracker.trackTeardown(operation);
    return;
  }
  if (snapshot.status === "opening" || snapshot.status === "error") {
    const requestId = refs.requestIdRef.current + 1;
    refs.requestIdRef.current = requestId;
    // Capture prior teardowns / superseded open cleanup before registering this
    // tracked delete operation so `trackTeardown` never awaits itself, while
    // `DELETE_STARTED` blocks any concurrent `open()` until deletion finishes.
    const priorTeardowns = tracker.awaitPendingTeardowns();
    applyEvent({
      requestId,
      ...(snapshot.target ? { target: snapshot.target } : {}),
      type: "DELETE_STARTED",
    });
    const operation = (async () => {
      await priorTeardowns;
      if (current && !current()) return;
      if (snapshot.target && snapshot.target.persistence !== "memory") {
        await deleteViaHost(snapshot.target, resolveKey);
      }
    })().finally(() => {
      applyEvent({ requestId, type: "DELETE_FINISHED" });
    });
    await tracker.trackTeardown(operation);
    return;
  }
  await tracker.awaitPendingTeardowns();
}

export function useEngineOpenAction(input: {
  readonly applyEvent: ApplyEngineEvent;
  readonly createEngineClient: CreateEngineClientFn | undefined;
  readonly refs: EngineProviderRefs;
}) {
  const { applyEvent, createEngineClient, refs } = input;
  return useCallback(
    async (options: CreateEngineClientOptions): Promise<EngineClient> => {
      if (!createEngineClient) {
        throw new Error(
          "Rust engine client is unavailable in this host configuration.",
        );
      }
      const requestId = refs.requestIdRef.current + 1;
      refs.requestIdRef.current = requestId;
      const target: EngineProviderTarget = {
        dbName: options.dbName,
        persistence: options.persistence,
        scopeKey: options.scopeKey,
      };
      const tracker = refs.teardownRef.current;
      // Even if a delete is currently in flight (`status: "deleting"`),
      // `OPEN_STARTED` tags this new attempt with `requestId` and blocks below
      // on `tracker.getPendingTeardown()` before calling `createEngineClient`
      // (covered by `EngineProvider.test.tsx`).
      const superseded = applyEvent({
        requestId,
        target,
        type: "OPEN_STARTED",
      });
      if (superseded.length > 0) {
        await tracker.trackTeardown(tracker.closeClientsBestEffort(superseded));
      }
      const pendingTeardown = tracker.getPendingTeardown();
      if (pendingTeardown) {
        await pendingTeardown.catch(() => undefined);
      }
      if (!refs.mountedRef.current || refs.requestIdRef.current !== requestId) {
        throw new Error("Rust engine open was superseded before completion.");
      }

      const openOptions: CreateEngineClientOptions = {
        ...options,
        onWaitingForAnotherTab: (waiting) => {
          options.onWaitingForAnotherTab?.(waiting);
          applyEvent({
            requestId,
            type: "WAITING_FOR_ANOTHER_TAB_CHANGED",
            waiting,
          });
        },
      };
      const attempt = runEngineOpenAttempt({
        applyEvent,
        createEngineClient,
        mountedRef: refs.mountedRef,
        openOptions,
        requestId,
        requestIdRef: refs.requestIdRef,
        tracker,
      });
      tracker.recordOpenAttempt(attempt);
      return attempt;
    },
    [applyEvent, createEngineClient, refs],
  );
}

export function useEngineDeleteActions(input: {
  readonly applyEvent: ApplyEngineEvent;
  readonly deleteViaHost: DeleteViaHostFn;
  readonly localIdentityNamespace: string | undefined;
  readonly refs: EngineProviderRefs;
  readonly storagePersistence: AppHostConfig["storagePersistence"];
}) {
  const {
    applyEvent,
    deleteViaHost,
    localIdentityNamespace,
    refs,
    storagePersistence,
  } = input;

  const deleteDatabase = useCallback(
    (current?: () => boolean) =>
      performDeleteDatabase({
        applyEvent,
        current,
        deleteViaHost,
        refs,
      }),
    [applyEvent, deleteViaHost, refs],
  );

  const purgeIdentityDatabase = useCallback(
    async (
      signingFingerprint: string,
      options?: PurgeIdentityDatabaseOptions,
    ): Promise<void> => {
      const dbName = sqliteDbNameForSigningFingerprint(signingFingerprint);
      const persistence =
        resolveStoragePersistencePolicy(storagePersistence).databasePersistence;
      const scopeKey = scopeKeyForIdentity(
        localIdentityNamespace,
        signingFingerprint,
      );
      const snapshot = refs.stateRef.current;
      if (
        (snapshot.status === "ready" ||
          snapshot.status === "opening" ||
          snapshot.status === "error") &&
        snapshot.target?.dbName === dbName
      ) {
        await performDeleteDatabase({
          applyEvent,
          current: undefined,
          deleteViaHost,
          refs,
          resolveKey: options?.resolveKey,
        });
        return;
      }
      if (
        snapshot.status === "deleting" &&
        snapshot.target?.dbName === dbName
      ) {
        await (refs.teardownRef.current.getPendingTeardown() ??
          Promise.resolve());
        return;
      }
      await refs.teardownRef.current.awaitPendingTeardowns();
      await deleteViaHost(
        { dbName, persistence, scopeKey },
        options?.resolveKey,
      );
    },
    [
      applyEvent,
      deleteViaHost,
      localIdentityNamespace,
      refs,
      storagePersistence,
    ],
  );

  return { deleteDatabase, purgeIdentityDatabase };
}
