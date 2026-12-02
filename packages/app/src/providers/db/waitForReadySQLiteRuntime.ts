import type { Tearleads } from "@tearleads/client-sdk";
import type { RefObject } from "react";

/**
 * Resolve once the SQLite runtime for `dbName` reaches "ready", reject if it
 * reaches "error" — spawning it (via `spawnRuntime`) when it is not already
 * booting. A newer readiness request rejects the stale waiter instead of
 * leaving its caller busy forever. A transient same-target teardown remains
 * pending so the managed recovery path can respawn and satisfy the original
 * waiter; once `dbName` has started booting, a fatal teardown to `"error"`
 * (which clears `currentDbNameRef`) rejects the waiter.
 */
export function waitForReadySQLiteRuntime(
  tearleads: Tearleads,
  currentDbNameRef: RefObject<string | null>,
  readinessGenerationRef: RefObject<number>,
  readinessGeneration: number,
  dbName: string,
  spawnRuntime: () => void,
): Promise<void> {
  if (
    tearleads.database.status === "ready" &&
    tearleads.database.client &&
    currentDbNameRef.current === dbName
  ) {
    return Promise.resolve();
  }

  let observedTarget = currentDbNameRef.current === dbName;

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = () => {
      if (settled) {
        return;
      }

      const { client, status } = tearleads.database.snapshot;
      observedTarget = observedTarget || currentDbNameRef.current === dbName;
      const outcome = readinessOutcome({
        client,
        currentDbName: currentDbNameRef.current,
        dbName,
        observedTarget,
        status,
        superseded: readinessGenerationRef.current !== readinessGeneration,
      });
      if (outcome === "pending") {
        return;
      }
      settled = true;
      unsubscribe?.();
      if (outcome === "ready") {
        resolve();
      } else {
        reject(outcome);
      }
    };

    unsubscribe = tearleads.database.subscribe(finish);
    finish();
    if (!settled) {
      spawnRuntime();
      finish();
    }
  });
}

function readinessOutcome(input: {
  readonly client: unknown;
  readonly currentDbName: string | null;
  readonly dbName: string;
  readonly observedTarget: boolean;
  readonly status: Tearleads["database"]["snapshot"]["status"];
  readonly superseded: boolean;
}): "pending" | "ready" | Error {
  if (input.superseded) {
    return new Error("SQLite database initialization was superseded.");
  }
  const sameTarget = input.currentDbName === input.dbName;
  if (input.status === "ready" && input.client && sameTarget) {
    return "ready";
  }
  if (
    input.status === "error" &&
    (sameTarget || (input.observedTarget && input.currentDbName === null))
  ) {
    return new Error("SQLite database failed to initialize.");
  }
  return "pending";
}
