import type { DatabaseStatus, Tearleads } from "@tearleads/client-sdk";
import {
  purgeOpfsSqliteDatabase,
  type SQLiteRuntime,
} from "@tearleads/client-sdk/sqlite";
import { type RefObject, useCallback, useMemo } from "react";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  type RuntimeRefs,
  type SQLiteRuntimeOperation,
  trackRuntimeOperation,
} from "./sqliteRuntimeOperation";
import {
  canReuseSQLiteRuntime,
  logSQLiteRuntimeReuseUnavailable,
  type ReusableSQLiteRuntime,
  releaseSQLiteRuntime,
  renewReusableSQLiteRuntime,
  resetSQLiteRuntimeDatabase,
  type SQLiteRuntimeResetMode,
} from "./sqliteRuntimeRetention";

function clearRuntimeState(
  refs: RuntimeRefs,
  tearleads: Tearleads,
  status: DatabaseStatus,
): void {
  refs.bootGenerationRef.current += 1;
  refs.bootingRef.current = false;
  refs.currentDbNameRef.current = null;
  tearleads.database.clear(status);
}

function terminateRuntime(
  refs: RuntimeRefs,
  tearleads: Tearleads,
  status: DatabaseStatus,
): void {
  const runtime = refs.runtimeRef.current;
  refs.runtimeRef.current = null;
  clearRuntimeState(refs, tearleads, status);
  if (!runtime) {
    return;
  }

  const pending = refs.runtimeOperationRef.current;
  if (pending?.runtime === runtime) {
    runtime.terminateNow();
    void trackRuntimeOperation(refs, runtime, Promise.resolve(), "release");
    return;
  }
  void trackRuntimeOperation(
    refs,
    runtime,
    releaseSQLiteRuntime(runtime),
    "release",
  );
}

function retainRuntimeAfterReset(params: {
  readonly refs: RuntimeRefs;
  readonly runtime: ReusableSQLiteRuntime;
  readonly mode: SQLiteRuntimeResetMode;
  readonly current?: (() => boolean) | undefined;
  readonly log: (message: string) => void;
}): Promise<void> {
  const { refs, runtime, mode, log } = params;
  const result = resetSQLiteRuntimeDatabase(
    runtime,
    mode,
    undefined,
    params.current,
  )
    .then(() => {
      // A purge may synchronously chain a name-based removal behind this close
      // and replace the operation gate. Runtime ownership is the authoritative
      // signal: every termination path clears it before the reset can settle.
      if (refs.runtimeRef.current === runtime) {
        renewReusableSQLiteRuntime(runtime);
      }
    })
    .catch((error: unknown) => {
      if (refs.runtimeRef.current === runtime) {
        refs.runtimeRef.current = null;
      }
      log(
        `Failed to ${mode} the reusable database runtime; worker terminated: ${unknownErrorMessage(error)}`,
      );
      throw error;
    });
  return trackRuntimeOperation(refs, runtime, result, mode);
}

function purgeCapturedDatabaseAfterOperation(params: {
  readonly dbName: string | null;
  readonly removeDatabase: (dbName: string) => Promise<void>;
  readonly operation: SQLiteRuntimeOperation;
  readonly refs: RuntimeRefs;
}): Promise<void> {
  const { dbName, operation, refs, removeDatabase } = params;
  let retainedRuntime: SQLiteRuntime | null = null;
  const result = operation.promise
    .then(() => {
      retainedRuntime = refs.runtimeRef.current;
      return dbName ? removeDatabase(dbName) : undefined;
    })
    .catch((error: unknown) => {
      if (refs.runtimeRef.current === retainedRuntime) {
        refs.runtimeRef.current = null;
      }
      retainedRuntime?.terminateNow();
      throw error;
    });
  // The pending close has renewed to an uninitialized client. Track deletion
  // of the captured database by name immediately so no waiter can boot between
  // the close settling and its OPFS removal.
  return trackRuntimeOperation(refs, operation.runtime, result, "purge");
}

function purgeCapturedDatabase(params: {
  readonly dbName: string | null;
  readonly removeDatabase: (dbName: string) => Promise<void>;
  readonly refs: RuntimeRefs;
  readonly runtime: SQLiteRuntime | null;
}): Promise<void> {
  const { dbName, refs, runtime, removeDatabase } = params;
  const result = Promise.resolve()
    .then(() => (dbName ? removeDatabase(dbName) : undefined))
    .catch((error: unknown) => {
      if (refs.runtimeRef.current === runtime) {
        refs.runtimeRef.current = null;
      }
      runtime?.terminateNow();
      throw error;
    });
  return trackRuntimeOperation(refs, runtime, result, "purge");
}

async function purgeNonReadySQLiteRuntime(params: {
  readonly dbName: string | null;
  readonly removeDatabase: (dbName: string) => Promise<void>;
  readonly retireRuntime: boolean;
  readonly refs: RuntimeRefs;
  readonly runtime: SQLiteRuntime;
  readonly tearleads: Tearleads;
}): Promise<void> {
  const { dbName, refs, retireRuntime, runtime, tearleads, removeDatabase } =
    params;
  if (retireRuntime) {
    terminateRuntime(refs, tearleads, "idle");
    const releaseOperation = refs.runtimeOperationRef.current;
    if (releaseOperation) {
      await purgeCapturedDatabaseAfterOperation({
        dbName,
        removeDatabase,
        operation: releaseOperation,
        refs,
      });
      return;
    }
  }
  await purgeCapturedDatabase({ dbName, removeDatabase, refs, runtime });
}

async function purgeSQLiteRuntime(params: {
  readonly current: () => boolean;
  readonly dbName: string | null;
  readonly removeDatabase: (dbName: string) => Promise<void>;
  readonly log: (message: string) => void;
  readonly refs: RuntimeRefs;
  readonly reuseWorker: boolean;
  readonly tearleads: Tearleads;
}): Promise<void> {
  const { dbName, log, refs, reuseWorker, tearleads, removeDatabase } = params;
  let runtime = refs.runtimeRef.current;
  const wasBooting = refs.bootingRef.current;
  const runtimeStatus = tearleads.database.status;
  const runtimeHadDatabase = refs.currentDbNameRef.current !== null;
  clearRuntimeState(refs, tearleads, "idle");

  if (runtime && wasBooting) {
    // close/delete can acknowledge before an in-flight init finishes acquiring
    // its database. Retire this worker before deleting by name so a zombie init
    // cannot survive onto a renewed connection.
    terminateRuntime(refs, tearleads, "idle");
    const releaseOperation = refs.runtimeOperationRef.current;
    if (releaseOperation) {
      await purgeCapturedDatabaseAfterOperation({
        dbName,
        removeDatabase,
        operation: releaseOperation,
        refs,
      });
      return;
    }
    runtime = null;
  }

  const pendingOperation = refs.runtimeOperationRef.current;
  if (pendingOperation) {
    // Install this purge as the synchronous successor to every in-flight
    // operation. Waiters already attached to the predecessor will then observe
    // this new gate before they can spawn, and a failed/no-op delete still gets
    // the captured name-based fallback.
    await purgeCapturedDatabaseAfterOperation({
      dbName,
      removeDatabase,
      operation: pendingOperation,
      refs,
    });
    return;
  }

  if (
    runtime &&
    runtimeStatus !== "ready" &&
    (runtimeStatus === "error" ||
      (!runtimeHadDatabase && canReuseSQLiteRuntime(reuseWorker, runtime)))
  ) {
    await purgeNonReadySQLiteRuntime({
      dbName,
      removeDatabase,
      retireRuntime: runtimeStatus === "error",
      refs,
      runtime,
      tearleads,
    });
    return;
  }

  // An idle runtime that still has a db name completed init but failed its
  // readability probe. Its worker owns the OPFS handle, and native WKWebViews
  // cannot delete that database from the main thread, so deliberately fall
  // through to the worker-side delete/renew path below.
  if (runtime && canReuseSQLiteRuntime(reuseWorker, runtime)) {
    await retainRuntimeAfterReset({
      refs,
      runtime,
      mode: "delete",
      current: params.current,
      log,
    });
    return;
  }
  if (runtime) {
    logSQLiteRuntimeReuseUnavailable(reuseWorker, runtime, log);
    refs.runtimeRef.current = null;
    // deleteData() is best-effort in the SDK and can resolve after a failure or
    // timeout. Destructive UI needs the actual delete acknowledgement.
    const result = resetSQLiteRuntimeDatabase(
      runtime,
      "delete",
      undefined,
      params.current,
    ).finally(() => runtime.terminateNow());
    await trackRuntimeOperation(refs, runtime, result, "delete");
    return;
  }
  if (dbName) {
    await purgeCapturedDatabase({
      dbName,
      removeDatabase,
      refs,
      runtime: null,
    });
  }
}

function usePurgeSQLiteRuntime({
  log,
  onResetWaitingForAnotherTab,
  refs,
  reuseWorker,
  targetDbNameRef,
  tearleads,
}: {
  readonly log: (message: string) => void;
  readonly onResetWaitingForAnotherTab?: (() => void) | undefined;
  readonly refs: RuntimeRefs;
  readonly reuseWorker: boolean;
  readonly targetDbNameRef: RefObject<string | null>;
  readonly tearleads: Tearleads;
}) {
  return useCallback(
    (requestedDbName?: string, current: () => boolean = () => true) => {
      if (!current()) return Promise.resolve();
      const removeDatabase = (name: string) =>
        purgeOpfsSqliteDatabase(name, current);
      const dbName =
        requestedDbName ??
        refs.currentDbNameRef.current ??
        targetDbNameRef.current;
      if (
        requestedDbName &&
        refs.currentDbNameRef.current !== requestedDbName
      ) {
        // A named wipe must never delete another identity's live database.
        // Queue behind any release and gate new boots until removal settles.
        const pending =
          refs.runtimeOperationRef.current?.promise ?? Promise.resolve();
        return trackRuntimeOperation(
          refs,
          null,
          pending.then(() => removeDatabase(requestedDbName)),
          "purge",
        );
      }
      onResetWaitingForAnotherTab?.();
      return purgeSQLiteRuntime({
        current,
        dbName,
        removeDatabase,
        log,
        refs,
        reuseWorker,
        tearleads,
      });
    },
    [
      log,
      onResetWaitingForAnotherTab,
      refs,
      reuseWorker,
      targetDbNameRef,
      tearleads,
    ],
  );
}

export function useSQLiteRuntimeActions(params: {
  readonly bootGenerationRef: RefObject<number>;
  readonly bootingRef: RefObject<boolean>;
  readonly currentDbNameRef: RefObject<string | null>;
  readonly log: (message: string) => void;
  readonly onResetWaitingForAnotherTab?: (() => void) | undefined;
  readonly reuseWorker: boolean;
  readonly runtimeOperationRef: RefObject<SQLiteRuntimeOperation | null>;
  readonly runtimeRef: RefObject<SQLiteRuntime | null>;
  readonly targetDbNameRef: RefObject<string | null>;
  readonly tearleads: Tearleads;
}) {
  const {
    bootGenerationRef,
    bootingRef,
    currentDbNameRef,
    log,
    onResetWaitingForAnotherTab,
    reuseWorker,
    runtimeOperationRef,
    runtimeRef,
    targetDbNameRef,
    tearleads,
  } = params;
  const refs = useMemo<RuntimeRefs>(
    () => ({
      bootGenerationRef,
      bootingRef,
      currentDbNameRef,
      runtimeOperationRef,
      runtimeRef,
    }),
    [
      bootGenerationRef,
      bootingRef,
      currentDbNameRef,
      runtimeOperationRef,
      runtimeRef,
    ],
  );

  const destroyCurrentRuntime = useCallback(
    (status: DatabaseStatus) => {
      onResetWaitingForAnotherTab?.();
      terminateRuntime(refs, tearleads, status);
    },
    [onResetWaitingForAnotherTab, refs, tearleads],
  );

  const clearCurrentRuntime = useCallback(
    (status: DatabaseStatus) => {
      onResetWaitingForAnotherTab?.();
      const runtime = runtimeRef.current;
      const wasBooting = bootingRef.current;
      clearRuntimeState(refs, tearleads, status);
      if (!runtime) {
        return;
      }
      if (wasBooting) {
        terminateRuntime(refs, tearleads, status);
        return;
      }
      if (runtimeOperationRef.current?.runtime === runtime) {
        return;
      }
      if (canReuseSQLiteRuntime(reuseWorker, runtime)) {
        void retainRuntimeAfterReset({ refs, runtime, mode: "close", log });
        return;
      }
      logSQLiteRuntimeReuseUnavailable(reuseWorker, runtime, log);
      terminateRuntime(refs, tearleads, status);
    },
    [
      bootingRef,
      log,
      onResetWaitingForAnotherTab,
      refs,
      reuseWorker,
      runtimeOperationRef,
      runtimeRef,
      tearleads,
    ],
  );

  const purgeCurrentRuntime = usePurgeSQLiteRuntime({
    log,
    onResetWaitingForAnotherTab,
    refs,
    reuseWorker,
    targetDbNameRef,
    tearleads,
  });

  return useMemo(
    () => ({
      clearCurrentRuntime,
      destroyCurrentRuntime,
      purgeCurrentRuntime,
    }),
    [clearCurrentRuntime, destroyCurrentRuntime, purgeCurrentRuntime],
  );
}
