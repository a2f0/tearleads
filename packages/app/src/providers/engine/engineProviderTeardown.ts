import type { EngineClient } from "@tearleads/client-sdk";
import type { DeleteEngineDatabaseFn } from "../../host/AppHostConfig";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import type { AppRuntimeState } from "./appRuntimeMachine";
import type {
  EngineProviderState,
  EngineProviderTarget,
} from "./engineProviderMachine";

export interface EngineLifecycleSnapshot {
  readonly activeDbName: string | null;
  readonly activeSigningFingerprint: string | null;
  readonly hasLifecycleOwner: boolean;
  readonly runtimeState: AppRuntimeState | null;
}

export interface EngineHostSnapshot {
  readonly engineState: EngineProviderState;
  readonly lifecycle: EngineLifecycleSnapshot;
}

export interface PurgeIdentityDatabaseOptions {
  readonly resolveKey?: (() => Promise<string | undefined>) | undefined;
}

export interface EngineLifecycleControls {
  readonly resolveSqliteKey: (() => Promise<string | undefined>) | null;
  readonly retry: (() => void) | null;
}

export const INITIAL_LIFECYCLE_SNAPSHOT: EngineLifecycleSnapshot = {
  activeDbName: null,
  activeSigningFingerprint: null,
  hasLifecycleOwner: false,
  runtimeState: null,
};

export function sameLifecycleSnapshot(
  a: EngineLifecycleSnapshot,
  b: EngineLifecycleSnapshot,
): boolean {
  return (
    a.activeDbName === b.activeDbName &&
    a.activeSigningFingerprint === b.activeSigningFingerprint &&
    a.hasLifecycleOwner === b.hasLifecycleOwner &&
    a.runtimeState === b.runtimeState
  );
}

export function scopeKeyForIdentity(
  namespace: string | null | undefined,
  signingFingerprint: string,
): string {
  return namespace ? `${namespace}:${signingFingerprint}` : signingFingerprint;
}

function terminateEngineClientSafely(client: EngineClient): void {
  try {
    if (typeof client.terminateNow === "function") {
      client.terminateNow();
      return;
    }
    void client.close().catch(() => {
      // Best-effort unload teardown when host transport has no synchronous terminateNow.
    });
  } catch {
    // Unload handlers must never throw while releasing handles.
  }
}

export interface EngineTeardownTracker {
  readonly awaitPendingTeardowns: () => Promise<void>;
  readonly closeClientsBestEffort: (
    clients: ReadonlyArray<EngineClient>,
  ) => Promise<void>;
  readonly getPendingTeardown: () => Promise<void> | null;
  readonly recordOpenAttempt: (attempt: Promise<unknown>) => void;
  readonly runWithClosingClient: (
    client: EngineClient,
    operation: () => Promise<void>,
  ) => Promise<void>;
  readonly terminateClients: (clients: ReadonlyArray<EngineClient>) => void;
  readonly trackTeardown: (operation: Promise<void>) => Promise<void>;
}

/**
 * Serializes active/pending engine close & delete operations and tracks
 * in-flight closing clients so a synchronous `pagehide` unload can still
 * terminate their workers immediately.
 */
export function createEngineTeardownTracker(): EngineTeardownTracker {
  const closingClients = new Set<EngineClient>();
  let pendingTeardown: Promise<void> | null = null;
  let pendingOpenCleanup: Promise<void> | null = null;

  return {
    async awaitPendingTeardowns() {
      const teardown = pendingTeardown;
      if (teardown) {
        await teardown.catch(() => undefined);
      }
      const openCleanup = pendingOpenCleanup;
      if (openCleanup) {
        await openCleanup.catch(() => undefined);
      }
    },
    async closeClientsBestEffort(clients) {
      if (clients.length === 0) return;
      for (const client of clients) {
        closingClients.add(client);
      }
      await Promise.all(
        clients.map((client) =>
          client
            .close()
            .catch(() => {
              // Best-effort engine teardown during close/unmount/supersede.
            })
            .finally(() => {
              closingClients.delete(client);
            }),
        ),
      );
    },
    getPendingTeardown: () => pendingTeardown,
    recordOpenAttempt(attempt) {
      const marker = attempt.then(
        () => undefined,
        () => undefined,
      );
      pendingOpenCleanup = marker;
      void marker.finally(() => {
        if (pendingOpenCleanup === marker) {
          pendingOpenCleanup = null;
        }
      });
    },
    async runWithClosingClient(client, operation) {
      closingClients.add(client);
      try {
        await operation();
      } finally {
        closingClients.delete(client);
      }
    },
    terminateClients(clients) {
      for (const client of clients) {
        closingClients.delete(client);
        terminateEngineClientSafely(client);
      }
      for (const closing of Array.from(closingClients)) {
        closingClients.delete(closing);
        terminateEngineClientSafely(closing);
      }
    },
    trackTeardown(operation) {
      const previous = pendingTeardown;
      const chained = (
        previous
          ? previous.catch(() => undefined).then(() => operation)
          : operation
      ).finally(() => {
        if (pendingTeardown === chained) {
          pendingTeardown = null;
        }
      });
      pendingTeardown = chained;
      return chained;
    },
  };
}

export async function deleteEngineTargetViaHost(input: {
  readonly deleteEngineDatabase: DeleteEngineDatabaseFn | undefined;
  readonly resolveKey: (() => Promise<string | undefined>) | null | undefined;
  readonly target: EngineProviderTarget;
}): Promise<void> {
  const { deleteEngineDatabase, resolveKey, target } = input;
  if (!deleteEngineDatabase) {
    if (target.persistence === "memory") {
      return;
    }
    throw new Error(
      "Deleting an unopened Rust engine database is unavailable in this host configuration.",
    );
  }
  let key: string | undefined;
  let keyResolutionError: unknown;
  if (target.persistence !== "memory" && resolveKey) {
    try {
      key = await resolveKey();
    } catch (error) {
      // Web OPFS and Electrobun delete persistent vaults by dbName without a
      // key (including while the local keyring is locked). Preserve the error
      // so native hosts that require a cipher key (e.g. Capacitor) surface the
      // underlying cause if deletion fails.
      keyResolutionError = error;
      key = undefined;
    }
  }
  try {
    await deleteEngineDatabase({
      dbName: target.dbName,
      ...(key !== undefined ? { key } : {}),
      persistence: target.persistence,
      scopeKey: target.scopeKey,
    });
  } catch (error) {
    if (keyResolutionError !== undefined) {
      throw new Error(
        `${unknownErrorMessage(error)} (SQLite key resolution failed: ${unknownErrorMessage(keyResolutionError)})`,
        { cause: keyResolutionError },
      );
    }
    throw error;
  }
}
