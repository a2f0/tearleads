import type { DatabaseStatus, Tearleads } from "@tearleads/client-sdk";
import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { type RefObject, useCallback, useRef } from "react";
import { sqliteDbNameForSigningFingerprint } from "./sqliteDbName";
import { canReuseSQLiteRuntime } from "./sqliteRuntimeRetention";
import { waitForReadySQLiteRuntime } from "./waitForReadySQLiteRuntime";

type SQLiteRuntimeStatus = DatabaseStatus;

function useEnsureReadyForDbName(params: {
  clearCurrentRuntime: (nextStatus: SQLiteRuntimeStatus) => void;
  currentDbNameRef: RefObject<string | null>;
  reuseWorker: boolean;
  runtimeRef: RefObject<SQLiteRuntime | null>;
  spawnRuntimeForDbName: (nextDbName: string) => void;
  targetDbNameRef: RefObject<string | null>;
  tearleads: Tearleads;
}) {
  const {
    clearCurrentRuntime,
    currentDbNameRef,
    reuseWorker,
    runtimeRef,
    spawnRuntimeForDbName,
    targetDbNameRef,
    tearleads,
  } = params;
  const readinessGenerationRef = useRef(0);
  const readinessTargetDbNameRef = useRef<string | null>(null);
  return useCallback(
    (nextDbName: string) => {
      if (readinessTargetDbNameRef.current !== nextDbName) {
        readinessTargetDbNameRef.current = nextDbName;
        readinessGenerationRef.current += 1;
      }
      const readinessGeneration = readinessGenerationRef.current;
      targetDbNameRef.current = nextDbName;
      const canReuse = canReuseSQLiteRuntime(reuseWorker, runtimeRef.current);
      if (
        !canReuse &&
        currentDbNameRef.current &&
        currentDbNameRef.current !== nextDbName
      ) {
        clearCurrentRuntime("idle");
      }
      if (
        (currentDbNameRef.current === nextDbName ||
          currentDbNameRef.current === null) &&
        tearleads.database.status === "error"
      ) {
        clearCurrentRuntime("idle");
      }

      return waitForReadySQLiteRuntime(
        tearleads,
        currentDbNameRef,
        readinessGenerationRef,
        readinessGeneration,
        nextDbName,
        () => spawnRuntimeForDbName(nextDbName),
      );
    },
    [
      clearCurrentRuntime,
      currentDbNameRef,
      reuseWorker,
      runtimeRef,
      spawnRuntimeForDbName,
      targetDbNameRef,
      tearleads,
    ],
  );
}

export function useSQLiteRuntimeControls(params: {
  clearCurrentRuntime: (nextStatus: SQLiteRuntimeStatus) => void;
  currentDbNameRef: RefObject<string | null>;
  log: (message: string) => void;
  purgeCurrentRuntime: (
    dbName?: string,
    current?: () => boolean,
  ) => Promise<void>;
  reuseWorker: boolean;
  runtimeRef: RefObject<SQLiteRuntime | null>;
  spawnRuntimeForDbName: (nextDbName: string) => void;
  targetDbNameRef: RefObject<string | null>;
  tearleads: Tearleads;
}) {
  const {
    clearCurrentRuntime,
    currentDbNameRef,
    log,
    purgeCurrentRuntime,
    reuseWorker,
    runtimeRef,
    spawnRuntimeForDbName,
    targetDbNameRef,
    tearleads,
  } = params;
  const ensureReadyForDbName = useEnsureReadyForDbName({
    clearCurrentRuntime,
    currentDbNameRef,
    reuseWorker,
    runtimeRef,
    spawnRuntimeForDbName,
    targetDbNameRef,
    tearleads,
  });

  const ensureIdentityReady = useCallback(
    (signingFingerprint: string) =>
      ensureReadyForDbName(
        sqliteDbNameForSigningFingerprint(signingFingerprint),
      ),
    [ensureReadyForDbName],
  );

  // Detach SDK consumers, close the decrypted database, and retain a capable
  // physical worker for the next boot.
  const clearWorker = useCallback(() => {
    clearCurrentRuntime("idle");
  }, [clearCurrentRuntime]);

  const purgeWorker = useCallback(
    async (current: () => boolean = () => true) => {
      const hadDatabase =
        currentDbNameRef.current !== null || targetDbNameRef.current !== null;
      await purgeCurrentRuntime(undefined, current);
      if (hadDatabase && current()) log("Local database wiped");
    },
    [currentDbNameRef, log, purgeCurrentRuntime, targetDbNameRef],
  );

  const purgeIdentityDatabase = useCallback(
    async (signingFingerprint: string) => {
      await purgeCurrentRuntime(
        sqliteDbNameForSigningFingerprint(signingFingerprint),
      );
      log(`Local identity database wiped: ${signingFingerprint}`);
    },
    [log, purgeCurrentRuntime],
  );

  return {
    clearWorker,
    ensureIdentityReady,
    purgeIdentityDatabase,
    purgeWorker,
  };
}
