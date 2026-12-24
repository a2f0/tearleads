import type {
  EngineWasmSyncStatus,
  EngineWasmWorkerSyncMethods,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineRequest } from "./coLocatedRustEngineProtocol";
import type {
  ActiveRustSyncConfigKey,
  CoLocatedRustSyncEffectRunner,
} from "./coLocatedRustSyncRunner";

export function normalizeActiveSyncConfig(config: {
  readonly apiOrigin: string;
  readonly appKind?: string | undefined;
  readonly deviceId: string;
  readonly userId: string;
}): ActiveRustSyncConfigKey {
  return {
    apiOrigin: config.apiOrigin,
    appKind: config.appKind ?? "documents",
    deviceId: config.deviceId,
    userId: config.userId,
  };
}

export function needsActiveSyncSessionUpdate(
  existing: EngineWasmSyncStatus,
  syncRunner: CoLocatedRustSyncEffectRunner,
  session: {
    readonly token: string;
    readonly loginWsTicket?: unknown;
  },
): boolean {
  return (
    !existing.authenticated ||
    !syncRunner.matchesActiveSessionToken(session.token) ||
    session.loginWsTicket !== undefined
  );
}

/**
 * Forgets the session a sign-out ends and aborts every request sent under it,
 * so that none holds a connection the sign-out's own request needs. Call it
 * before applying the status that starts that request.
 */
export function dropSignedOutWork(
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
): void {
  syncRunner?.clearActiveSyncConfig();
  syncRunner?.abortInFlightFetches();
}

type OmitSyncRequestId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustSyncCommandRequest = OmitSyncRequestId<
  Extract<
    CoLocatedRustEngineRequest,
    {
      readonly method:
        | "syncStart"
        | "syncSetSession"
        | "syncInstallCredentials"
        | "syncNow"
        | "syncStatus"
        | "syncLogout"
        | "syncSetOnline";
    }
  >
>;

type SyncStartRequest = Extract<
  CoLocatedRustSyncCommandRequest,
  { readonly method: "syncStart" }
>;

function setRustSyncOnline(
  engine: EngineWasmWorkerSyncMethods,
  online: boolean,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): EngineWasmSyncStatus {
  if (!online) {
    syncRunner?.abortInFlightFetches();
  }
  const status = engine.syncSetOnline(online);
  syncRunner?.applyStatus(status);
  return status;
}

function tryReuseActiveRustSync(
  engine: EngineWasmWorkerSyncMethods,
  request: SyncStartRequest,
  syncRunner: CoLocatedRustSyncEffectRunner,
): boolean {
  try {
    const existing = engine.syncStatus();
    if (existing.lifecycle !== "active") {
      return false;
    }
    // Sync asks as soon as it is online, so that comes after the new session.
    if (request.online === false) setRustSyncOnline(engine, false, syncRunner);
    if (request.session !== undefined) {
      if (needsActiveSyncSessionUpdate(existing, syncRunner, request.session)) {
        engine.syncSetSession(request.session);
        syncRunner.setActiveSessionToken(request.session.token);
      }
      if (request.initialCrawl !== false) {
        engine.syncRequestCrawl();
      }
    }
    if (request.online) setRustSyncOnline(engine, true, syncRunner);
    return true;
  } catch {
    return false;
  }
}

function handleRustSyncStart(
  engine: EngineWasmWorkerSyncMethods,
  request: SyncStartRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): EngineWasmSyncStatus {
  const normalizedConfig = normalizeActiveSyncConfig(request.config);
  const reusedActive = syncRunner?.matchesActiveSyncConfig(normalizedConfig)
    ? tryReuseActiveRustSync(engine, request, syncRunner)
    : false;
  if (!reusedActive) {
    syncRunner?.stop();
    engine.syncInit(request.config);
    syncRunner?.setActiveSyncConfig(
      normalizedConfig,
      request.session?.token ?? null,
    );
    // Before the session is there, so that nothing is sent for it.
    if (request.online === false) engine.syncSetOnline(false);
    if (request.session !== undefined) {
      engine.syncSetSession(request.session);
      if (request.initialCrawl !== false) {
        engine.syncRequestCrawl();
      }
    }
  }
  const status = engine.syncStep();
  syncRunner?.applyStatus(status);
  return status;
}

export function dispatchRustSyncCommand(
  engine: EngineWasmWorkerSyncMethods,
  request: CoLocatedRustSyncCommandRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus } {
  switch (request.method) {
    case "syncStart":
      return {
        kind: "syncStatus",
        status: handleRustSyncStart(engine, request, syncRunner),
      };
    case "syncSetSession": {
      engine.syncSetSession(request.session);
      syncRunner?.setActiveSessionToken(request.session.token);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncInstallCredentials": {
      const installStatus = engine.syncInstallCredentials(request.credentials);
      syncRunner?.applyStatus(installStatus);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncNow": {
      const options: {
        containerId?: string;
        parentId?: string;
        resetBackoff?: boolean;
        retryItemId?: string;
      } = {};
      if (request.parentId !== undefined) options.parentId = request.parentId;
      if (request.containerId !== undefined) {
        options.containerId = request.containerId;
      }
      if (request.resetBackoff !== undefined) {
        options.resetBackoff = request.resetBackoff;
      }
      if (request.retryItemId !== undefined) {
        options.retryItemId = request.retryItemId;
      }
      engine.syncRequestCrawl(options);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncStatus":
      return { kind: "syncStatus", status: engine.syncStatus() };
    case "syncLogout": {
      dropSignedOutWork(syncRunner);
      const status = engine.syncLogout(
        request.revokeSession !== undefined
          ? { revokeSession: request.revokeSession }
          : undefined,
      );
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetOnline":
      return {
        kind: "syncStatus",
        status: setRustSyncOnline(engine, request.online, syncRunner),
      };
  }
}

/**
 * Edits a folder's name, icon, or primary document, and then steps sync. A
 * refused edit steps it too: if the stored name does not open, the engine has
 * asked for the sync that repairs it. A step reports its own errors, so the
 * error of the edit is the one that is thrown.
 */
export function editFolderThenKickSync<T>(
  engine: Pick<EngineWasmWorkerSyncMethods, "syncStep">,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  edit: () => T,
): T {
  try {
    return edit();
  } finally {
    kickActiveSyncAfterWrite(engine, syncRunner);
  }
}

export function kickActiveSyncAfterWrite(
  engine: Pick<EngineWasmWorkerSyncMethods, "syncStep">,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): void {
  if (!syncRunner?.isSyncActive()) {
    return;
  }
  try {
    const status = engine.syncStep();
    syncRunner.applyStatus(status);
  } catch (error: unknown) {
    syncRunner.reportError(error);
  }
}
