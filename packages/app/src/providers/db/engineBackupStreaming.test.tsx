import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type BackupProgress,
  createBlobByteSource,
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type FileSaver,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  ENGINE_BACKUP_STREAM_CHUNK_BYTES,
  hidesRestoredFolders,
} from "./engineBackupStreaming";
import { useLocalBackupOperations } from "./useLocalBackupOperations";

afterEach(cleanup);

function makeStreamingBackupClient(options?: {
  readonly failOnAppendChunkIndex?: number;
  readonly failOnFinishExport?: boolean;
  readonly failOnReadChunkIndex?: number;
  readonly onDispatch?: (method: EngineClientCommand["method"]) => void;
}): {
  readonly client: EngineClient;
  readonly commands: EngineClientCommand[];
  readonly restoredChunks: Uint8Array[];
} {
  const commands: EngineClientCommand[] = [];
  const restoredChunks: Uint8Array[] = [];
  const exportChunks = [
    new Uint8Array([0x54, 0x42, 0x55, 0x31]),
    new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]),
  ];
  const totalExportBytes = exportChunks.reduce(
    (sum, chunk) => sum + chunk.byteLength,
    0,
  );

  const { client } = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      commands.push(command);
      options?.onDispatch?.(command.method);
      switch (command.method) {
        case "migrateSchema":
          return {
            kind: "migrated",
            result: { schemaVersion: 25, tableCount: 74 },
          };
        case "beginBackupExport":
          return {
            kind: "backupExportStarted",
            result: {
              blobBytes: 42,
              blobCount: 2,
              chunkCount: exportChunks.length,
              chunkSizeBytes: ENGINE_BACKUP_STREAM_CHUNK_BYTES,
              fileName: "tearleads-backup.tbu",
              rowCount: 11,
              sessionId: "exp-1",
              tableCount: 4,
              totalBytes: totalExportBytes,
            },
          };
        case "readBackupExportChunk": {
          const idx = command.chunkIndex ?? 0;
          if (options?.failOnReadChunkIndex === idx) {
            throw new Error("export chunk read boom");
          }
          const bytes = exportChunks[idx] ?? new Uint8Array();
          const bytesRead = exportChunks
            .slice(0, idx + 1)
            .reduce((sum, c) => sum + c.byteLength, 0);
          return {
            kind: "backupExportChunk",
            result: {
              byteLength: bytes.byteLength,
              bytes,
              bytesRead,
              chunkIndex: idx,
              done: idx >= exportChunks.length - 1,
              sessionId: command.sessionId,
              totalBytes: totalExportBytes,
            },
          };
        }
        case "finishBackupExport":
          if (options?.failOnFinishExport) {
            throw new Error("finish cleanup boom");
          }
          return {
            kind: "backupExportFinished",
            result: {
              bytesRead: totalExportBytes,
              completed: true,
              fileName: "tearleads-backup.tbu",
              sessionId: command.sessionId,
              totalBytes: totalExportBytes,
            },
          };
        case "beginBackupRestore":
          return {
            kind: "backupRestoreStarted",
            result: { sessionId: "res-1" },
          };
        case "appendBackupRestoreChunk": {
          const idx = command.chunkIndex ?? 0;
          if (options?.failOnAppendChunkIndex === idx) {
            throw new Error("restore chunk append boom");
          }
          restoredChunks.push(command.bytes.slice());
          const totalBytesReceived = restoredChunks.reduce(
            (sum, c) => sum + c.byteLength,
            0,
          );
          return {
            kind: "backupRestoreChunkAppended",
            result: {
              byteLength: command.bytes.byteLength,
              chunkIndex: idx,
              sessionId: command.sessionId,
              totalBytesReceived,
            },
          };
        }
        case "finishBackupRestore":
          return {
            kind: "backupRestored",
            result: {
              droppedFileCount: 1,
              droppedMoveCount: 2,
              rebuiltFtsTables: 2,
              restoredBlobCount: 3,
              rowCount: 15,
              signingFingerprint: "fp-restored",
              tableCount: 5,
            },
          };
        case "abortBackupSession":
          return {
            kind: "backupSessionAborted",
            result: { aborted: true, sessionId: command.sessionId },
          };
        default:
          throw new Error(`unexpected command: ${command.method}`);
      }
    },
  });

  return { client, commands, restoredChunks };
}

async function renderBackupHarness(
  fake: ReturnType<typeof makeStreamingBackupClient>,
  apiBaseUrl: string,
) {
  const captured: {
    backup: ReturnType<typeof useLocalBackupOperations> | null;
    generateKey: (() => Promise<boolean>) | null;
    tearleads: Tearleads | null;
  } = { backup: null, generateKey: null, tearleads: null };

  function Probe() {
    captured.backup = useLocalBackupOperations();
    captured.generateKey = useIdentity().generateKey;
    captured.tearleads = useTearleads();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl,
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: async () => fake.client,
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: apiBaseUrl.replace(/^http/, "ws"),
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe />
    </AppRuntimeProvider>,
  );

  await act(async () => {
    await captured.generateKey?.();
  });
  await waitFor(() => {
    expect(fake.commands.some((c) => c.method === "migrateSchema")).toBe(true);
  });
  const { backup, tearleads } = captured;
  expect(backup).not.toBeNull();
  return { backup, tearleads, view };
}

test("useLocalBackupOperations streams export and multi-chunk restore through EngineClient in rust-engine mode", async () => {
  const fake = makeStreamingBackupClient();
  const { backup, tearleads, view } = await renderBackupHarness(
    fake,
    "https://api.tearleads.com/v1",
  );
  if (!backup || !tearleads) return;
  const logError = spyOn(tearleads, "logError").mockReturnValue();

  // Unencrypted streaming export passes allowUnencrypted: true and reassembles chunks.
  const exportProgress: BackupProgress[] = [];
  const exported = await backup.exportLocalBackup({
    onProgress: (p) => exportProgress.push(p),
  });
  expect(exported.fileName).toBe("tearleads-backup.tbu");
  expect(exported.bytes).toEqual(
    new Uint8Array([0x54, 0x42, 0x55, 0x31, 0x10, 0x20, 0x30, 0x40, 0x50]),
  );
  expect(exported.summary).toEqual({
    blobBytes: 42,
    blobCount: 2,
    missingBlobCount: 0,
    rowCount: 11,
    tableCount: 4,
  });
  const beginExport = fake.commands.find(
    (c) => c.method === "beginBackupExport",
  );
  expect(beginExport?.method).toBe("beginBackupExport");
  if (beginExport?.method === "beginBackupExport") {
    expect(beginExport.options.allowUnencrypted).toBe(true);
    expect(beginExport.options.password).toBeUndefined();
  }
  expect(exportProgress.length).toBeGreaterThanOrEqual(2);

  // Encrypted multi-chunk streaming restore splits source > 256 KiB and passes canonical trustDomain.
  const payload = new Uint8Array(ENGINE_BACKUP_STREAM_CHUNK_BYTES + 128);
  payload.fill(0x7c);
  const { droppedFileCount, droppedMoveCount, foldersAreHidden, summary } =
    await backup.restoreLocalBackup({
      password: "passphrase-123",
      source: createBlobByteSource(payload),
    });
  expect(droppedFileCount).toBe(1);
  expect(droppedMoveCount).toBe(2);
  expect(summary).toEqual({
    blobBytes: 0,
    blobCount: 3,
    missingBlobCount: 0,
    rowCount: 15,
    tableCount: 5,
  });
  // This engine fails to say which root is the user's. The backup is restored.
  expect(foldersAreHidden).toBe(false);
  expect(logError).toHaveBeenCalledTimes(1);
  expect(fake.restoredChunks).toHaveLength(2);
  expect(fake.restoredChunks[0]?.byteLength).toBe(
    ENGINE_BACKUP_STREAM_CHUNK_BYTES,
  );
  expect(fake.restoredChunks[1]?.byteLength).toBe(128);
  const beginRestore = fake.commands.find(
    (c) => c.method === "beginBackupRestore",
  );
  if (beginRestore?.method === "beginBackupRestore") {
    expect(beginRestore.options).toEqual({
      password: "passphrase-123",
      totalBytes: payload.byteLength,
      trustDomain: "https://api.tearleads.com",
    });
  }

  view.unmount();
});

test("useLocalBackupOperations calls abortBackupSession when streaming export or restore fails mid-stream", async () => {
  const fake = makeStreamingBackupClient({
    failOnAppendChunkIndex: 0,
    failOnReadChunkIndex: 1,
  });
  const { backup, view } = await renderBackupHarness(
    fake,
    "http://localhost:3001",
  );
  if (!backup) return;

  await expect(
    backup.exportLocalBackup({ password: "secret" }),
  ).rejects.toThrow("export chunk read boom");
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });

  await expect(
    backup.restoreLocalBackup({
      source: createBlobByteSource(new Uint8Array([1, 2, 3, 4])),
    }),
  ).rejects.toThrow("restore chunk append boom");
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "res-1",
  });

  view.unmount();
});

test.each([
  ["the engine knows the user's root", "known", ["/"], false],
  ["the install made its root itself", "local", ["/"], false],
  ["the restored root is not checked yet", null, ["/", "Plans"], true],
  ["the backup had no folder", null, [], false],
] as const)(
  "folders are hidden after a restore only if a new root covers them: %s",
  async (_, root, names, isHidden) => {
    let seenRootSigningPublicKey: string | null | undefined;
    const { client } = createFakeEngineClient({
      dispatch: async (command) => {
        if (command.method === "getOrganizationRoot") {
          seenRootSigningPublicKey = command.input.rootSigningPublicKey;
          return {
            kind: "organizationRoot",
            root: {
              localRootContainerId: root === "local" ? "root" : null,
              rootContainerId: root === "known" ? "root" : null,
            },
          };
        }
        return {
          containers: names.map((name) => ({
            displayName: name,
            effectiveAccessLevel: "admin",
            id: name,
            localUpdatedAt: "2026-01-01T00:00:00Z",
            organizationId: "org-1",
            parentId: name === "/" ? null : "/",
            rootLaneMember: true,
            systemSlot: null,
          })),
          kind: "containers",
        };
      },
    });
    expect(
      await hidesRestoredFolders(client, "https://api.test", "root-pk-b64"),
    ).toBe(isHidden);
    expect(seenRootSigningPublicKey).toBe("root-pk-b64");
  },
);

test("useLocalBackupOperations.exportLocalBackupToFile opens save destination before beginBackupExport, handles cancel/post-drain cancel/cleanup failure, and aborts on sink error", async () => {
  const order: string[] = [];
  let failFinish = false;
  const fake = makeStreamingBackupClient({
    failOnFinishExport: false,
    onDispatch: (method) => {
      order.push(`dispatch:${method}`);
    },
  });
  const { backup, tearleads, view } = await renderBackupHarness(
    fake,
    "https://api.tearleads.com/v1",
  );
  if (!backup || !tearleads) return;
  const logError = spyOn(tearleads, "logError").mockImplementation(
    () => undefined,
  );

  // 1) Picker opens BEFORE beginBackupExport so transient user activation stays valid.
  const streamedChunks: Uint8Array[] = [];
  let legacySaveCalled = false;
  const streamingSaver: FileSaver = {
    async saveFile() {
      legacySaveCalled = true;
    },
    async saveFileStream(request) {
      order.push("saveFileStream:open");
      expect(request.fileName).toMatch(/^tearleads-local-backup-.*\.tbu$/u);
      for await (const chunk of request.chunks) {
        streamedChunks.push(chunk.slice());
      }
      return "saved";
    },
  };
  const streamedResult = await backup.exportLocalBackupToFile({
    fileSaver: streamingSaver,
  });
  expect(streamedResult.cancelled).toBe(false);
  expect(legacySaveCalled).toBe(false);
  expect(order.indexOf("saveFileStream:open")).toBeLessThan(
    order.indexOf("dispatch:beginBackupExport"),
  );
  expect(streamedChunks).toEqual([
    new Uint8Array([0x54, 0x42, 0x55, 0x31]),
    new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]),
  ]);
  expect(fake.commands.at(-1)).toEqual({
    method: "finishBackupExport",
    sessionId: "exp-1",
  });

  // 2) Early picker cancellation returns "cancelled" without ever calling beginBackupExport.
  const commandCountBeforeCancel = fake.commands.length;
  const earlyCancelResult = await backup.exportLocalBackupToFile({
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream() {
        return "cancelled";
      },
    },
  });
  expect(earlyCancelResult.cancelled).toBe(true);
  expect(fake.commands.length).toBe(commandCountBeforeCancel);

  // 3) Post-drain cancellation (e.g. share sheet dismissed after reading) aborts staged session.
  const postDrainCancel = await backup.exportLocalBackupToFile({
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream(request) {
        for await (const _chunk of request.chunks) {
          // Consume chunks before simulating post-write dismissal.
        }
        return "cancelled";
      },
    },
  });
  expect(postDrainCancel.cancelled).toBe(true);
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });

  // 4) Sink write failure aborts staged session and rethrows.
  await expect(
    backup.exportLocalBackupToFile({
      fileSaver: {
        async saveFile() {
          throw new Error("should not call saveFile");
        },
        async saveFileStream(request) {
          for await (const _chunk of request.chunks) {
            throw new Error("disk sink full");
          }
          return "saved";
        },
      },
    }),
  ).rejects.toThrow("disk sink full");
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });

  view.unmount();

  // 5) finishBackupExport cleanup failure after a completed save logs and aborts best-effort without failing export.
  failFinish = true;
  const finishFailFake = makeStreamingBackupClient({
    failOnFinishExport: failFinish,
  });
  const finishHarness = await renderBackupHarness(
    finishFailFake,
    "https://api.tearleads.com/v1",
  );
  if (!finishHarness.backup || !finishHarness.tearleads) return;
  const cleanupLogError = spyOn(
    finishHarness.tearleads,
    "logError",
  ).mockImplementation(() => undefined);
  const finishFailResult = await finishHarness.backup.exportLocalBackupToFile({
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream(request) {
        for await (const _chunk of request.chunks) {
          // Streamed cleanly to disk.
        }
        return "saved";
      },
    },
  });
  expect(finishFailResult.cancelled).toBe(false);
  expect(cleanupLogError).toHaveBeenCalledTimes(1);
  expect(finishFailFake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });
  expect(logError).not.toHaveBeenCalled();
  finishHarness.view.unmount();
});
