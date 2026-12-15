import { describe, expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { runEngineRefreshRootLane } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import { makeBaseSyncStatus } from "../../../test/helpers/engineIntegrationHarness";

describe("runEngineRefreshRootLane", () => {
  test("ignores a stale pre-dispatch rootRefreshInProgress=false status buffered before syncRefreshRootLane resolves", async () => {
    const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
    const emit = (status: EngineWasmSyncStatus) => {
      for (const listener of listeners) listener(status);
    };

    const client = {
      async dispatch(
        command: EngineClientCommand,
      ): Promise<EngineClientCommandResult> {
        if (command.method === "syncStatus") {
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({
              rootListingConfirmed: true,
              rootListingConfirmedGeneration: 5,
              rootRefreshInProgress: false,
            }),
          };
        }
        if (command.method === "syncRefreshRootLane") {
          // Stale background status pair from an earlier refresh arrives BEFORE
          // syncRefreshRootLane starts!
          emit(
            makeBaseSyncStatus({
              rootListingConfirmed: true,
              rootListingConfirmedGeneration: 5,
              rootRefreshInProgress: true,
            }),
          );
          emit(
            makeBaseSyncStatus({
              rootListingConfirmed: true,
              rootListingConfirmedGeneration: 5,
              rootRefreshInProgress: false,
            }),
          );
          // Actual refresh finishes asynchronously after dispatch returns.
          queueMicrotask(() => {
            emit(
              makeBaseSyncStatus({
                rootListingConfirmed: true,
                rootListingConfirmedGeneration: 6,
                rootRefreshInProgress: false,
              }),
            );
          });
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({
              rootListingConfirmed: true,
              rootListingConfirmedGeneration: 5,
              rootRefreshInProgress: true,
            }),
          };
        }
        throw new Error(`Unexpected command ${command.method}`);
      },
      onSyncStatus(listener: (status: EngineWasmSyncStatus) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as EngineClient;

    const confirmed = await runEngineRefreshRootLane(client, {
      confirmRootChildListing: true,
      timeoutMs: 2_000,
    });
    expect(confirmed).toBe(true);
  });

  test("returns false immediately when syncRefreshRootLane does not enter inProgress or advance generation", async () => {
    const client = {
      async dispatch(
        command: EngineClientCommand,
      ): Promise<EngineClientCommandResult> {
        if (
          command.method === "syncStatus" ||
          command.method === "syncRefreshRootLane"
        ) {
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({
              authenticated: false,
              rootListingConfirmed: false,
              rootListingConfirmedGeneration: 2,
              rootRefreshInProgress: false,
            }),
          };
        }
        throw new Error(`Unexpected command ${command.method}`);
      },
      onSyncStatus: () => () => undefined,
    } as unknown as EngineClient;

    const confirmed = await runEngineRefreshRootLane(client, {
      timeoutMs: 2_000,
    });
    expect(confirmed).toBe(false);
  });
});
