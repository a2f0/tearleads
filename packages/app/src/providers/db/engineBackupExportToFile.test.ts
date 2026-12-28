import { expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
  FileSaver,
  SaveFileRequest,
} from "@tearleads/client-sdk";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { exportLocalBackupToFileSaver } from "./engineBackupExportToFile";
import { ENGINE_BACKUP_STREAM_CHUNK_BYTES } from "./engineBackupStreaming";

const SAMPLE_CHUNKS = [
  new Uint8Array([0x54, 0x42, 0x55, 0x31]),
  new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]),
] as const;

const TOTAL_SAMPLE_BYTES = SAMPLE_CHUNKS.reduce(
  (sum, chunk) => sum + chunk.byteLength,
  0,
);

function makeExportClient(options?: {
  readonly failOnFinishExport?: boolean;
  readonly onDispatch?: (method: EngineClientCommand["method"]) => void;
}): {
  readonly client: EngineClient;
  readonly commands: EngineClientCommand[];
} {
  const commands: EngineClientCommand[] = [];
  const { client } = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      commands.push(command);
      options?.onDispatch?.(command.method);
      switch (command.method) {
        case "beginBackupExport":
          return {
            kind: "backupExportStarted",
            result: {
              blobBytes: 42,
              blobCount: 2,
              chunkCount: SAMPLE_CHUNKS.length,
              chunkSizeBytes: ENGINE_BACKUP_STREAM_CHUNK_BYTES,
              fileName: "engine-generated.tbu",
              rowCount: 11,
              sessionId: "exp-1",
              tableCount: 4,
              totalBytes: TOTAL_SAMPLE_BYTES,
            },
          };
        case "readBackupExportChunk": {
          const idx = command.chunkIndex ?? 0;
          const bytes = SAMPLE_CHUNKS[idx] ?? new Uint8Array();
          const bytesRead = SAMPLE_CHUNKS.slice(0, idx + 1).reduce(
            (sum, chunk) => sum + chunk.byteLength,
            0,
          );
          return {
            kind: "backupExportChunk",
            result: {
              byteLength: bytes.byteLength,
              bytes,
              bytesRead,
              chunkIndex: idx,
              done: idx >= SAMPLE_CHUNKS.length - 1,
              sessionId: command.sessionId,
              totalBytes: TOTAL_SAMPLE_BYTES,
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
              bytesRead: TOTAL_SAMPLE_BYTES,
              completed: true,
              fileName: "engine-generated.tbu",
              sessionId: command.sessionId,
              totalBytes: TOTAL_SAMPLE_BYTES,
            },
          };
        case "abortBackupSession":
          return {
            kind: "backupSessionAborted",
            result: { aborted: true, sessionId: command.sessionId },
          };
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    },
  });
  return { client, commands };
}

test("opens save destination before beginBackupExport and streams all chunks", async () => {
  const order: string[] = [];
  const { client, commands } = makeExportClient({
    onDispatch: (method) => {
      order.push(`dispatch:${method}`);
    },
  });
  const streamedChunks: Uint8Array[] = [];
  let savedFileName = "";
  const fileSaver: FileSaver = {
    async saveFile() {
      throw new Error("should not call saveFile");
    },
    async saveFileStream(request) {
      order.push("saveFileStream:open");
      savedFileName = request.fileName;
      for await (const chunk of request.chunks) {
        streamedChunks.push(chunk.slice());
      }
      return "saved";
    },
  };

  const result = await exportLocalBackupToFileSaver(client, {
    databaseId: "db-1",
    fileSaver,
    signingFingerprint: "abcdef1234567890",
  });

  expect(result.cancelled).toBe(false);
  expect(result.fileName).toBe(savedFileName);
  expect(result.fileName).toMatch(
    /^tearleads-local-backup-abcdef123456-.*\.tbu$/u,
  );
  expect(order.indexOf("saveFileStream:open")).toBeLessThan(
    order.indexOf("dispatch:beginBackupExport"),
  );
  expect(streamedChunks).toEqual([...SAMPLE_CHUNKS]);
  expect(commands.at(-1)).toEqual({
    method: "finishBackupExport",
    sessionId: "exp-1",
  });
});

test("cancelling before reading chunks skips beginBackupExport altogether", async () => {
  const { client, commands } = makeExportClient();
  const result = await exportLocalBackupToFileSaver(client, {
    databaseId: "db-1",
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream() {
        return "cancelled";
      },
    },
    signingFingerprint: "abcdef1234567890",
  });

  expect(result.cancelled).toBe(true);
  expect(commands).toHaveLength(0);
});

test("post-drain cancellation aborts the staged export session and returns cancelled", async () => {
  const { client, commands } = makeExportClient();
  const result = await exportLocalBackupToFileSaver(client, {
    databaseId: "db-1",
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream(request) {
        for await (const _chunk of request.chunks) {
          // Consume stream before simulating post-stage dismissal (e.g. share sheet).
        }
        return "cancelled";
      },
    },
    signingFingerprint: "abcdef1234567890",
  });

  expect(result.cancelled).toBe(true);
  expect(commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });
});

test("returning saved without draining the stream aborts and throws instead of reporting cancelled", async () => {
  const { client, commands } = makeExportClient();
  await expect(
    exportLocalBackupToFileSaver(client, {
      databaseId: "db-1",
      fileSaver: {
        async saveFile() {
          throw new Error("should not call saveFile");
        },
        async saveFileStream(request) {
          for await (const _chunk of request.chunks) {
            break;
          }
          return "saved";
        },
      },
      signingFingerprint: "abcdef1234567890",
    }),
  ).rejects.toThrow(
    "Backup export stream ended before all bytes were written.",
  );

  expect(commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });
});

test("sink write error aborts staged export session and rethrows", async () => {
  const { client, commands } = makeExportClient();
  await expect(
    exportLocalBackupToFileSaver(client, {
      databaseId: "db-1",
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
      signingFingerprint: "abcdef1234567890",
    }),
  ).rejects.toThrow("disk sink full");

  expect(commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });
});

test("finishBackupExport failure after a saved stream logs and aborts best-effort without failing export", async () => {
  const { client, commands } = makeExportClient({ failOnFinishExport: true });
  const cleanupErrors: unknown[] = [];

  const result = await exportLocalBackupToFileSaver(client, {
    databaseId: "db-1",
    fileSaver: {
      async saveFile() {
        throw new Error("should not call saveFile");
      },
      async saveFileStream(request) {
        for await (const _chunk of request.chunks) {
          // Stream written completely.
        }
        return "saved";
      },
    },
    onCleanupError: (error) => {
      cleanupErrors.push(error);
    },
    signingFingerprint: "abcdef1234567890",
  });

  expect(result.cancelled).toBe(false);
  expect(cleanupErrors).toHaveLength(1);
  expect(commands.at(-1)).toEqual({
    method: "abortBackupSession",
    sessionId: "exp-1",
  });
});

test("legacy FileSaver without saveFileStream uses single-buffer exportLocalBackupViaEngineClient fallback", async () => {
  const { client, commands } = makeExportClient();
  const saved: SaveFileRequest[] = [];
  const result = await exportLocalBackupToFileSaver(client, {
    databaseId: "db-1",
    fileSaver: {
      async saveFile(request) {
        saved.push(request);
      },
    },
    signingFingerprint: "abcdef1234567890",
  });

  expect(result.cancelled).toBe(false);
  expect(result.fileName).toBe("engine-generated.tbu");
  expect(saved).toHaveLength(1);
  expect(saved[0]?.fileName).toBe("engine-generated.tbu");
  expect([...(saved[0]?.data ?? [])]).toEqual([
    0x54, 0x42, 0x55, 0x31, 0x10, 0x20, 0x30, 0x40, 0x50,
  ]);
  expect(commands.at(-1)).toEqual({
    method: "finishBackupExport",
    sessionId: "exp-1",
  });
});
