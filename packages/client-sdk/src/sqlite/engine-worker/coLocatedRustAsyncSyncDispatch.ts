import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineCommand as EngineClientCommand } from "./coLocatedRustCommandTypes";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "./coLocatedRustEngineProtocol";
import {
  dropSignedOutWork,
  needsActiveSyncSessionUpdate,
  normalizeActiveSyncConfig,
} from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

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

async function tryReuseActiveAsyncSync(
  engine: AsyncEngineHost,
  command: SyncStartCommand,
  syncRunner: CoLocatedRustSyncEffectRunner,
  setOnline: SetOnline,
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
        syncRunner.setActiveSessionToken(command.session.token);
      }
      if (command.initialCrawl !== false) {
        await engine.syncRequestCrawl();
      }
    }
    if (command.online) await setOnline(true);
    return true;
  } catch {
    return false;
  }
}

async function handleAsyncSyncStart(
  engine: AsyncEngineHost,
  command: SyncStartCommand,
  setOnline: SetOnline,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): Promise<Awaited<ReturnType<AsyncEngineHost["syncStep"]>>> {
  const cfg = normalizeActiveSyncConfig(command.config);
  const reused = syncRunner?.matchesActiveSyncConfig(cfg)
    ? await tryReuseActiveAsyncSync(engine, command, syncRunner, setOnline)
    : false;
  if (!reused) {
    syncRunner?.stop();
    await engine.syncInit(command.config);
    syncRunner?.setActiveSyncConfig(cfg, command.session?.token ?? null);
    // Before the session is there, so that nothing is sent for it.
    if (command.online === false) await engine.syncSetOnline(false);
    if (command.session !== undefined) {
      await engine.syncSetSession(command.session);
      if (command.initialCrawl !== false) {
        await engine.syncRequestCrawl();
      }
    }
  }
  return engine.syncStep();
}

export async function dispatchAsyncSyncCommand(
  engine: AsyncEngineHost,
  command: SyncRemoteCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  const applyIfOpen = (
    status: Awaited<ReturnType<AsyncEngineHost["syncStep"]>>,
  ) => {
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
      );
      applyIfOpen(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetSession": {
      await engine.syncSetSession(command.session);
      syncRunner?.setActiveSessionToken(command.session.token);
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
