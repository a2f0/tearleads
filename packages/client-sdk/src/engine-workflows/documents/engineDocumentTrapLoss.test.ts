import { describe, expect, test } from "bun:test";
import { createEngineClient } from "../../engine/engineClient";
import { rpcOk } from "../../engine/engineProtoWire.testUtils";
import { createWorkerEngineTransport } from "../../engine/workerEngineTransport";
import { createCoLocatedRustEngineCoordinator } from "../../sqlite/engine-worker/coLocatedRustEngineCoordinator";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import {
  buildScriptedTrappingWasm,
  createImmediateLockManager,
  createRealWorkerOverHost,
  createStubChannel,
  INSTALL_BLOB_KEY_OK,
  VERSION_OK,
} from "../../sqlite/engine-worker/loro-lifetime/loroHostLifetimeIntegration.testUtils";
import {
  findSavedDocumentUpgrade,
  runAcrossEngineLoss,
} from "./engineDocumentEngineLoss";

function createTrappingDocumentClient(dbName: string) {
  // Each worker handles InstallBlobKey, GetVersion, MigrateSchema, and then
  // traps (`unreachable`) on the very next RPC (`readDocument`).
  const wasmModule = buildScriptedTrappingWasm([
    INSTALL_BLOB_KEY_OK,
    VERSION_OK,
    rpcOk([]),
  ]);
  let workerStarts = 0;
  const coordinator = createCoLocatedRustEngineCoordinator({
    createBroadcastChannel: createStubChannel,
    createWorker: () => {
      workerStarts += 1;
      return createRealWorkerOverHost(wasmModule);
    },
    locks: createImmediateLockManager(),
    openOptions: {
      cipher: "chacha20",
      dbName,
      key: "c".repeat(64),
      persistence: "memory",
      runtimePeerSeed: "seed-doc-trap",
      scopeKey: `scope-${dbName}`,
    },
    retryBaseDelayMs: 5,
  });
  return {
    client: createEngineClient(createWorkerEngineTransport(coordinator)),
    getWorkerStarts: () => workerStarts,
  };
}

describe("WASM traps inside engine-loss document recovery", () => {
  test("findSavedDocumentUpgrade fails immediately when readDocument traps instead of retrying forever", async () => {
    const { client, getWorkerStarts } = createTrappingDocumentClient(
      "vault-doc-upgrade-trap",
    );
    try {
      let upgradeError: unknown;
      try {
        await findSavedDocumentUpgrade({
          beforeAlreadyMatched: false,
          client,
          expectedKind: "note",
          expectedText: "updated",
          localId: "doc-trap-1",
          patch: { title: "Updated" },
          // Bound retries if a regression ever treats a trap as EngineLostError.
          stillCurrent: () => getWorkerStarts() < 3,
        });
      } catch (error) {
        upgradeError = error;
      }
      expect(getWorkerStarts()).toBe(1);
      expect(upgradeError).toBeInstanceOf(Error);
      expect(isEngineLostError(upgradeError)).toBe(false);
      expect((upgradeError as Error).message).toMatch(
        /WASM trapped|unreachable/i,
      );
    } finally {
      await client.close();
    }
  });

  test("runAcrossEngineLoss fails immediately when its command traps instead of resending", async () => {
    const { client, getWorkerStarts } =
      createTrappingDocumentClient("vault-doc-run-trap");
    try {
      let runCalls = 0;
      let runError: unknown;
      try {
        await runAcrossEngineLoss({
          client,
          findDone: async () => null,
          run: async () => {
            runCalls += 1;
            await client.dispatch({
              localId: "doc-trap-1",
              method: "readDocument",
            });
            return "unreachable";
          },
          stillCurrent: () => getWorkerStarts() < 3,
        });
      } catch (error) {
        runError = error;
      }
      expect(runCalls).toBe(1);
      expect(getWorkerStarts()).toBe(1);
      expect(runError).toBeInstanceOf(Error);
      expect(isEngineLostError(runError)).toBe(false);
      expect((runError as Error).message).toMatch(/WASM trapped|unreachable/i);
    } finally {
      await client.close();
    }
  });
});
