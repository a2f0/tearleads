import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  createEngineRuntimeShell,
  type DocumentHistory,
  type EngineClient,
  type EngineTransport,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import {
  type AsyncLoadableDocumentHistory,
  openEngineDocumentHistoryFromSnapshot,
} from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  buildRustLoroSnapshotForTest,
  createInMemoryEngineClientFactory,
} from "../../../test/helpers/inMemoryEngineClientFactory";
import * as IdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import * as SdkProvider from "../../providers/sdk/TearleadsProvider";
import { useDocumentHistoryVerification } from "./useDocumentHistoryVerification";

const restorers: Array<() => void> = [];
const openClients: EngineClient[] = [];

afterEach(async () => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
  for (const client of openClients.splice(0)) {
    await client.close();
  }
});

async function createRealInMemoryEngineClient(dbName: string) {
  const factory = createInMemoryEngineClientFactory();
  const client = await factory.createEngineClient({
    dbName,
    key: "11".repeat(32),
    persistence: "memory",
    scopeKey: dbName,
  });
  openClients.push(client);
  await client.dispatch({ method: "migrateSchema" });
  return client;
}

test("openEngineDocumentHistoryFromSnapshot replays a detached snapshot through the Rust engine without SQLite rows", async () => {
  const built = await buildRustLoroSnapshotForTest({
    documentKind: "note",
    localId: "signed-only-doc",
    text: "Signed server history text",
  });
  const client = await createRealInMemoryEngineClient("detached-history-test");
  const history = await openEngineDocumentHistoryFromSnapshot(
    client,
    "other-local-id",
    built.snapshot,
  );
  if (!history) {
    throw new Error("Expected detached EngineDocumentHistory");
  }
  try {
    expect(history.stops.length).toBeGreaterThanOrEqual(1);
    await history.ensureStopLoaded?.(0);
    expect(history.viewAt(0).text).toBe("Signed server history text");
    expect(history.versionAt(history.stops.length - 1).length).toBe(1);
  } finally {
    history.close();
  }
  expect(() => history.viewAt(0)).toThrow(/closed/i);
});

test("useDocumentHistoryVerification handles verified, mismatch with detached Rust replay, and unavailable outcomes", async () => {
  const realClient = await createRealInMemoryEngineClient(
    "verify-hook-engine-test",
  );
  const signedBuilt = await buildRustLoroSnapshotForTest({
    documentKind: "note",
    localId: "doc-signed",
    text: "Authoritative signed content",
  });
  const localVersion = [{ counter: 4, peerId: "101" }];
  const ranges = [
    {
      authorityKind: "direct" as const,
      createdAt: "2026-12-01T00:00:00.000Z",
      endCounter: 5,
      peerId: "101",
      signedAt: "2026-12-01T00:00:00.000Z",
      startCounter: 0,
      updateId: "upd-1",
      writerKeyFingerprint: "fp-alice",
      writerUserId: "user-alice",
    },
  ];
  // Wrap the real engine client so loadDocumentSummary reports a synced
  // documentId while inspectDocumentHistory runs directly against real Rust.
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (command.method === "loadDocumentSummary") {
        return {
          document: {
            containerId: "root-1",
            createdAt: "2026-12-01T00:00:00.000Z",
            documentId: "remote-doc-1",
            documentKind: "note",
            effectiveAccessLevel: "write",
            icon: null,
            localId: command.localId,
            organizationId: null,
            title: "Local note",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          kind: "documentSummary",
        };
      }
      return realClient.dispatch(command);
    },
  };
  const engineClient = createEngineClient(transport);
  openClients.push(engineClient);

  const shell = createEngineRuntimeShell();
  shell.network.setOnline(true);
  restorers.push(() => shell.dispose());
  const tearleadsSpy = spyOn(SdkProvider, "useTearleads").mockReturnValue(
    shell,
  );
  const engineSpy = spyOn(
    IdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(engineClient);
  const authSpy = spyOn(
    engineWorkflows,
    "ensureAuthenticatedEngineSyncSession",
  ).mockResolvedValue(undefined);
  let nextPayload: Readonly<Record<string, unknown>> = {
    localVersion,
    ranges,
    serverAhead: false,
    servedUpdateCount: 1,
    status: "verified",
    voidUpdateCount: 0,
  };
  const workflowSpy = spyOn(
    engineWorkflows,
    "runEngineRemoteContainerMutation",
  ).mockImplementation(async () => nextPayload);
  restorers.push(
    () => workflowSpy.mockRestore(),
    () => authSpy.mockRestore(),
    () => engineSpy.mockRestore(),
    () => tearleadsSpy.mockRestore(),
  );

  const capture: DocumentHistory = {
    changeAt: () => {
      throw new Error("unused");
    },
    close: () => undefined,
    stops: [
      {
        committedAt: 1000,
        endCounter: 5,
        index: 0,
        peerId: "101",
        startCounter: 0,
      },
    ],
    versionAt: () => localVersion,
    viewAt: () => {
      throw new Error("unused");
    },
  };

  const hook = renderHook(() =>
    useDocumentHistoryVerification("local-doc-1", capture),
  );

  // 1. Verified verdict directly from Rust payload.
  act(() => hook.result.current.verify());
  await waitFor(() => {
    expect(hook.result.current.state.status).toBe("verified");
  });
  expect(hook.result.current.state).toMatchObject({
    report: {
      localVersion,
      ranges,
      serverAhead: false,
      voidUpdateCount: 0,
    },
    status: "verified",
  });

  // 2. Mismatch verdict opens detached Rust replay from signedSnapshotBase64.
  nextPayload = {
    localVersion,
    ranges,
    serverAhead: true,
    servedUpdateCount: 1,
    signedSnapshotBase64: signedBuilt.snapshot,
    status: "mismatch",
    voidUpdateCount: 0,
  };
  act(() => hook.result.current.verify());
  await waitFor(() => {
    expect(hook.result.current.state.status).toBe("mismatch");
  });
  if (hook.result.current.state.status !== "mismatch") {
    throw new Error("Expected mismatch state");
  }
  const signed = hook.result.current.state
    .signed as AsyncLoadableDocumentHistory;
  await signed.ensureStopLoaded?.(0);
  expect(signed.viewAt(0).text).toBe("Authoritative signed content");

  // 3. Unavailable (not_synced) verdict from Rust when server holds zero updates.
  nextPayload = {
    reason: "not_synced",
    servedUpdateCount: 0,
    status: "unavailable",
    voidUpdateCount: 0,
  };
  act(() => hook.result.current.verify());
  await waitFor(() => {
    expect(hook.result.current.state.status).toBe("unavailable");
  });
  expect(hook.result.current.state).toMatchObject({
    reason: "not_synced",
    status: "unavailable",
  });
  // Previous mismatch replay was closed when the next run started.
  expect(() => signed.viewAt(0)).toThrow(/closed/i);

  // 4. Unavailable (too_large and rejected) verdicts pass through from Rust.
  for (const reason of ["too_large", "rejected"] as const) {
    nextPayload = {
      reason,
      servedUpdateCount: 10,
      status: "unavailable",
      voidUpdateCount: 0,
    };
    act(() => hook.result.current.verify());
    await waitFor(() => {
      expect(hook.result.current.state).toMatchObject({
        reason,
        status: "unavailable",
      });
    });
  }
});
