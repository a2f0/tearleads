import type { EngineWasmSyncMethods } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResultPayload,
} from "./coLocatedRustEngineProtocol";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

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
        | "syncLogout";
    }
  >
>;

export function dispatchRustSyncCommand(
  engine: EngineWasmSyncMethods,
  request: CoLocatedRustSyncCommandRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): CoLocatedRustEngineResultPayload {
  switch (request.method) {
    case "syncStart": {
      syncRunner?.stop();
      engine.syncInit(request.config);
      if (request.session !== undefined) {
        engine.syncSetSession(request.session);
        if (request.initialCrawl !== false) {
          engine.syncRequestCrawl();
        }
      }
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncSetSession": {
      engine.syncSetSession(request.session);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncInstallCredentials": {
      engine.syncInstallCredentials(request.credentials);
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncNow": {
      engine.syncRequestCrawl({
        ...(request.parentId !== undefined
          ? { parentId: request.parentId }
          : {}),
        ...(request.containerId !== undefined
          ? { containerId: request.containerId }
          : {}),
      });
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncStatus":
      return { kind: "syncStatus", status: engine.syncStatus() };
    case "syncLogout": {
      syncRunner?.abortInFlightFetches();
      const status = engine.syncLogout();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
  }
}

export function kickActiveSyncAfterWrite(
  engine: EngineWasmSyncMethods,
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
