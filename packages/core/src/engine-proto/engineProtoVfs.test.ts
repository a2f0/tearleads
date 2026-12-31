import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  captureCoreErrorCode,
  createBunSqliteAdapter,
  createMemoryBlobStore,
  loadEngineWasmModule,
  openMemoryEngineWasmHost,
} from "../engine-wasm/engineWasm.testUtils";
import { EngineWasmHostImpl } from "../engine-wasm/engineWasmHostImpl";
import { MAX_ENGINE_WASM_REQUEST_BYTES } from "../engine-wasm/engineWasmState";
import {
  createAsyncEngineProtoClients,
  createEngineProtoClients,
  type EngineWasmHost,
  VfsEntryKind,
} from "../engineWasm";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import { openNativeMemoryEngine } from "../native";
import type { CoreWasmTransport } from "../transport";

const NOW_ISO = "2026-12-15T12:00:00.000Z";

function seedServerBoundNote(
  host: Pick<EngineWasmHost, "saveDocument" | "upsertContainer">,
): void {
  const organizationId = "org-vfs-1";
  host.upsertContainer({
    displayName: "Notes",
    effectiveAccessLevel: "write",
    id: "c-vfs-notes",
    organizationId,
  });
  host.saveDocument({
    containerId: "c-vfs-notes",
    documentId: "srv-vfs-doc-1",
    effectiveAccessLevel: "write",
    localId: "local-vfs-doc-1",
    organizationId,
    text: "VFS Welcome\n\nHello from engine proto.",
  });
}

function assertVfsProtoRoundTrip(
  transport: CoreWasmTransport,
  seed: () => void,
): void {
  const clients = createEngineProtoClients(transport);
  clients.system.migrateSchema({});
  seed();

  expect(clients.vfs.vfsStat({ path: "/" }).attr).toMatchObject({
    inode: 1n,
    kind: VfsEntryKind.DIRECTORY,
    writable: false,
  });
  expect(
    clients.vfs.vfsReadDir({ path: "/" }).entries.map((entry) => entry.name),
  ).toEqual(["Notes"]);

  const notesDir = clients.vfs.vfsReadDir({ path: "/Notes" });
  expect(notesDir.entries.map((entry) => entry.name)).toEqual([
    "VFS Welcome.md",
  ]);
  expect(notesDir.entries[0]?.attr).toMatchObject({
    kind: VfsEntryKind.FILE,
    writable: true,
  });

  const readBefore = clients.vfs.vfsReadFile({
    path: "/Notes/VFS Welcome.md",
  });
  expect(new TextDecoder().decode(readBefore.data)).toBe(
    "VFS Welcome\n\nHello from engine proto.",
  );

  const updated = clients.vfs.vfsUpdateNote({
    contentUtf8: "VFS Welcome\n\nEdited over binary proto.",
    fileName: "VFS Welcome.md",
    folderPath: "/Notes",
    nowIso: NOW_ISO,
    runtimePeerSeed: "ts-vfs-proto-seed",
  });
  expect(updated.localId).toBe("local-vfs-doc-1");
  expect(updated.documentId).toBe("srv-vfs-doc-1");
  expect(updated.fileName).toBe("VFS Welcome.md");
  expect(updated.queuedUpdateId).toBeDefined();
  expect(updated.queuedUpdateId?.length).toBeGreaterThan(0);

  // Re-saving identical content queues no 0-op update.
  const noop = clients.vfs.vfsUpdateNote({
    contentUtf8: "VFS Welcome\n\nEdited over binary proto.",
    fileName: "VFS Welcome.md",
    folderPath: "/Notes",
    nowIso: NOW_ISO,
    runtimePeerSeed: "ts-vfs-proto-seed",
  });
  expect(noop.queuedUpdateId).toBeUndefined();

  const readAfter = clients.vfs.vfsReadFile({
    path: "/Notes/VFS Welcome.md",
  });
  expect(new TextDecoder().decode(readAfter.data)).toBe(
    "VFS Welcome\n\nEdited over binary proto.",
  );

  expect(
    captureCoreErrorCode(() => clients.vfs.vfsStat({ path: "/DoesNotExist" })),
  ).toBe(ErrorCode.NOT_FOUND);
  expect(
    captureCoreErrorCode(() => clients.vfs.vfsStat({ path: "/bad\uD800path" })),
  ).toBe(ErrorCode.INVALID_ARGUMENT);
}

describe("EngineVfsService binary Protobuf parity and WASM ABI", () => {
  test("the engine file that the app downloads has no EngineVfsService", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    try {
      host.migrateSchema();
      const { vfs } = createEngineProtoClients(host.protoTransport());
      const calls = [
        () => vfs.vfsStat({ path: "/" }),
        () => vfs.vfsReadDir({ path: "/" }),
        () => vfs.vfsReadFile({ path: "/Notes/VFS Welcome.md" }),
        () => vfs.vfsUpdateNote({ fileName: "a.md", folderPath: "/Notes" }),
      ];
      for (const call of calls)
        expect(captureCoreErrorCode(call)).toBe(ErrorCode.UNIMPLEMENTED);
    } finally {
      close();
    }
  });

  test("EngineVfsService works over native and CoreAsyncTransport", async () => {
    const nativeHost = openNativeMemoryEngine({
      runtimePeerSeed: "native-vfs-proto-seed",
    });
    try {
      assertVfsProtoRoundTrip(nativeHost.protoTransport(), () =>
        seedServerBoundNote(nativeHost),
      );

      const asyncClients = createAsyncEngineProtoClients({
        dispatch: async (req) => nativeHost.callRawProto(req),
      });
      const asyncRead = await asyncClients.vfs.vfsReadFile({
        path: "/Notes/VFS Welcome.md",
      });
      expect(new TextDecoder().decode(asyncRead.data)).toBe(
        "VFS Welcome\n\nEdited over binary proto.",
      );
    } finally {
      nativeHost.close();
    }
  });

  test("compiled tearleads_engine_wasm retires tearleads_engine_call and enforces proto size limit", async () => {
    const wasmModule = await loadEngineWasmModule();
    const exportNames = WebAssembly.Module.exports(wasmModule).map(
      (exp) => exp.name,
    );
    expect(exportNames).toContain("tearleads_engine_proto_call");
    expect(exportNames).not.toContain("tearleads_engine_call");
    const db = new Database(":memory:");
    const impl = new EngineWasmHostImpl({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      nowMs: () => 1_775_520_000_000,
      wasmModule,
    });
    try {
      expect(
        captureCoreErrorCode(() =>
          impl.callRawProto({
            byteLength: MAX_ENGINE_WASM_REQUEST_BYTES + 1,
          } as Uint8Array),
        ),
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      impl.dispose();
      db.close();
    }
  });
});
