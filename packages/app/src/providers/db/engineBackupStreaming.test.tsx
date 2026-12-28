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
  readonly failOnReadChunkIndex?: number;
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

test("useLocalBackupOperations.exportLocalBackupToFile streams chunks directly into saveFileStream, aborts on cancel, and aborts on sink error", async () => {
  const fake = makeStreamingBackupClient();
  const { backup, view } = await renderBackupHarness(
    fake,
    "https://api.tearleads.com/v1",
  );
  if (!backup) return;

  // 1) Happy-path streaming into FileSaver.saveFileStream without hitting saveFile.
  const streamedChunks: Uint8Array[] = [];
  let legacySaveCalled = false;
  const streamingSaver: FileSaver = {
    async saveFile() {
      legacySaveCalled = true;
    },
    async saveFileStream(request) {
      expect(request.fileName).toBe("tearleads-backup.tbu");
      expect(request.totalBytes).toBe(9);
      for await (const chunk of request.chunks) {
        streamedChunks.push(chunk.slice());
      }
    },
  };
  const streamedResult = await backup.exportLocalBackupToFile({
    fileSaver: streamingSaver,
  });
  expect(streamedResult.cancelled).toBe(false);
  expect(legacySaveCalled).toBe(false);
  expect(streamedChunks).toEqual([
    new Uint8Array([0x54, 0x42, 0x55, 0x31]),
    new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]),
  ]);
  expect(fake.commands.at(-1)).toEqual({
    method: "finishBackupExport",
    sessionId: "exp-1",
  });

  // 2) Early cancellation (saveFileStream returns without consuming chunks) aborts staged session.
  const cancellingSaver: FileSaver = {
    async saveFile() {
      throw new Error("should not call saveFile");
    },
    async saveFileStream() {
      // Simulate user dismissing showSaveFilePicker before reading any chunks.
    },
  };
  const cancelledResult = await backup.exportLocalBackupToFile({
    fileSaver: cancellingSaver,
  });
  expect(cancelledResult.cancelled).toBe(true);
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });

  // 3) Sink write failure aborts staged session and rethrows the error.
  const failingSaver: FileSaver = {
    async saveFile() {
      throw new Error("should not call saveFile");
    },
    async saveFileStream(request) {
      for await (const _chunk of request.chunks) {
        throw new Error("disk sink full");
      }
    },
  };
  await expect(
    backup.exportLocalBackupToFile({ fileSaver: failingSaver }),
  ).rejects.toThrow("disk sink full");
  expect(fake.commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });

  view.unmount();
});
