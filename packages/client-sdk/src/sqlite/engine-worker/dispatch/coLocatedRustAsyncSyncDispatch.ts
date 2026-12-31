import {
  type EngineWasmSyncStatus,
  EngineWasmTrappedError,
  type EngineWasmWorkerSyncMethods,
} from "@tearleads/core/engine-wasm";
import type {
  ActiveRustSyncConfigKey,
  CoLocatedRustSyncEffectRunner,
} from "../coLocatedRustSyncRunner";
import type { CoLocatedRustEngineCommand as EngineClientCommand } from "../protocol/coLocatedRustCommandTypes";

export type SyncOrAsyncMethods<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : T[K];
};

/** Sync control host satisfied by both synchronous and async engine hosts. */
export type DispatchEngineSyncHost =
  SyncOrAsyncMethods<EngineWasmWorkerSyncMethods>;

export type SyncRemoteCommand = Extract<
  EngineClientCommand,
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
>;

type SyncStartCommand = Extract<
  SyncRemoteCommand,
  { readonly method: "syncStart" }
>;

type SetOnline = (online: boolean) => Promise<unknown>;

function normalizeActiveSyncConfig(config: {
  readonly apiOrigin: string;
  readonly appKind?: string | undefined;
  readonly deviceId: string;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string;
}): ActiveRustSyncConfigKey {
  return {
    apiOrigin: config.apiOrigin,
    appKind: config.appKind ?? "documents",
    deviceId: config.deviceId,
    ...(config.transparencyTrustManifestJson !== undefined
      ? { transparencyTrustManifestJson: config.transparencyTrustManifestJson }
      : {}),
    userId: config.userId,
  };
}

function needsActiveSyncSessionUpdate(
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

async function tryReuseActiveAsyncSync(
  engine: DispatchEngineSyncHost,
  command: SyncStartCommand,
  syncRunner: CoLocatedRustSyncEffectRunner,
  setOnline: SetOnline,
  isClosed?: () => boolean,
): Promise<boolean> {
  try {
    const cur = await engine.syncStatus();
    if (cur.lifecycle !== "active") {
      return false;
    }
    // Sync asks as soon as it is online, so that comes after the new session.
    if (command.online === false) await setOnline(false);
    if (command.session !== undefined) {
      if (needsActiveSyncSessionUpdate(cur, syncRunner, command.session)) {
        await engine.syncSetSession(command.session);
        if (!isClosed?.()) {
          syncRunner.setActiveSessionToken(command.session.token);
        }
      }
      if (command.initialCrawl !== false) {
        await engine.syncRequestCrawl();
      }
    }
    if (command.online) await setOnline(true);
    return true;
  } catch (error: unknown) {
    if (error instanceof EngineWasmTrappedError) {
      throw error;
    }
    return false;
  }
}

async function handleAsyncSyncStart(
  engine: DispatchEngineSyncHost,
  command: SyncStartCommand,
  setOnline: SetOnline,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineWasmSyncStatus> {
  const cfg = normalizeActiveSyncConfig(command.config);
  const reused = syncRunner?.matchesActiveSyncConfig(cfg)
    ? await tryReuseActiveAsyncSync(
        engine,
        command,
        syncRunner,
        setOnline,
        isClosed,
      )
    : false;
  let retainedLoroVisibleLifetimes: ReadonlyArray<string> | undefined;
  if (!reused) {
    syncRunner?.stop();
    const initStatus = await engine.syncInit(command.config);
    retainedLoroVisibleLifetimes = initStatus.retainedLoroVisibleLifetimes;
    if (!isClosed?.()) {
      syncRunner?.setActiveSyncConfig(cfg, command.session?.token ?? null);
    }
    // Before the session is there, so that nothing is sent for it.
    if (command.online === false) await engine.syncSetOnline(false);
    if (command.session !== undefined) {
      await engine.syncSetSession(command.session);
      if (command.initialCrawl !== false) {
        await engine.syncRequestCrawl();
      }
    }
  }
  const status = await engine.syncStep();
  return retainedLoroVisibleLifetimes !== undefined
    ? { ...status, retainedLoroVisibleLifetimes }
    : status;
}

export async function dispatchAsyncSyncCommand(
  engine: DispatchEngineSyncHost,
  command: SyncRemoteCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<{
  readonly kind: "syncStatus";
  readonly status: EngineWasmSyncStatus;
}> {
  const applyIfOpen = (status: EngineWasmSyncStatus) => {
    if (!isClosed?.()) {
      syncRunner?.applyStatus(status);
    }
  };
  const setOnline = async (online: boolean) => {
    if (!online) {
      syncRunner?.abortInFlightFetches();
    }
    const status = await engine.syncSetOnline(online);
    applyIfOpen(status);
    return status;
  };
  switch (command.method) {
    case "syncStart": {
      const status = await handleAsyncSyncStart(
        engine,
        command,
        setOnline,
        syncRunner,
        isClosed,
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetSession": {
      await engine.syncSetSession(command.session);
      if (!isClosed?.()) {
        syncRunner?.setActiveSessionToken(command.session.token);
      }
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncInstallCredentials": {
      applyIfOpen(await engine.syncInstallCredentials(command.credentials));
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncNow": {
      const { containerId, parentId, resetBackoff, retryItemId } = command;
      await engine.syncRequestCrawl({
        ...(parentId !== undefined ? { parentId } : {}),
        ...(containerId !== undefined ? { containerId } : {}),
        ...(resetBackoff !== undefined ? { resetBackoff } : {}),
        ...(retryItemId !== undefined ? { retryItemId } : {}),
      });
      const status = await engine.syncStep();
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncStatus":
      return { kind: "syncStatus", status: await engine.syncStatus() };
    case "syncLogout": {
      dropSignedOutWork(syncRunner);
      const status = await engine.syncLogout(
        command.revokeSession !== undefined
          ? { revokeSession: command.revokeSession }
          : undefined,
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetOnline":
      return { kind: "syncStatus", status: await setOnline(command.online) };
  }
}
