import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  BlobThumbnailStatus,
  createEngineProtoClients,
  createEngineWasmHost,
  type EngineProtoClients,
  EngineWasmTrappedError,
  OrganizationBillingPhaseKind,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
} from "./engineWasm";
import {
  createBunSqliteAdapter,
  createMemoryBlobStore,
  ENGINE_WASM_PATH,
} from "./engineWasm.testUtils";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { openNativeMemoryEngine } from "./native";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

function assertProtoRoundTrip(
  transport: CoreWasmTransport,
  expectedJsonVersion: {
    readonly version: string;
    readonly schemaVersion: number;
    readonly tableCount: number;
  },
  getJsonTableCount: () => number,
): EngineProtoClients {
  const clients = createEngineProtoClients(transport);

  expect(transport.coreVersion()).toBe(expectedJsonVersion.version);

  const ver = clients.system.getVersion({});
  expect(ver.version).toBe(expectedJsonVersion.version);
  expect(ver.schemaVersion).toBe(expectedJsonVersion.schemaVersion);
  expect(ver.tableCount).toBe(expectedJsonVersion.tableCount);
  expect(ver.registeredKinds).toContain("note");

  const mig = clients.system.migrateSchema({});
  expect(mig.schemaVersion).toBe(ver.schemaVersion);
  expect(mig.tableCount).toBe(ver.tableCount);

  const stats = clients.system.getDatabaseCharacteristics({});
  expect(stats.tableCount).toBe(getJsonTableCount());
  expect(stats.tableCount).toBeGreaterThanOrEqual(70);

  // Encrypted blob round-trip via Protobuf matches real encrypted storage.
  const payload = new TextEncoder().encode("unified-proto-blob-bytes");
  const wrote = clients.blobs.writeBlob({
    data: payload,
    storageKey: "proto/test-blob",
  });
  expect(wrote.storageKey).toBe("proto/test-blob");
  expect(wrote.byteLength).toBe(BigInt(payload.byteLength));

  // Blob key is already installed by host open; attempting to escalate the
  // local seeding latch policy must fail closed with INVALID_ARGUMENT without
  // overwriting the installed key (previously written blob remains readable).
  let escalationErr: unknown;
  try {
    clients.system.installBlobKey({
      allowLocalSeeding: true,
      blobKey: new Uint8Array(32).fill(9),
      blobNamespace: "duplicate-ns",
    });
  } catch (err: unknown) {
    escalationErr = err;
  }
  expect(escalationErr).toBeInstanceOf(TearleadsCoreError);
  expect((escalationErr as TearleadsCoreError).code).toBe(
    ErrorCode.INVALID_ARGUMENT,
  );

  const read = clients.blobs.readBlob({ storageKey: "proto/test-blob" });
  expect(read.data).toEqual(payload);

  const info = clients.blobs.listBlobInfo({ limit: 10n, offset: 0n });
  expect(info.totalCount).toBe(0n);
  expect(info.rows).toEqual([]);

  const thumb = clients.thumbnails.recordBlobThumbnail({
    mimeType: "image/webp",
    status: BlobThumbnailStatus.READY,
    storageKey: "proto/test-blob",
  });
  expect(thumb.status).toBe(BlobThumbnailStatus.READY);

  const gotThumb = clients.thumbnails.getBlobThumbnail({
    storageKey: "proto/test-blob",
  });
  expect(gotThumb.thumbnail?.mimeType).toBe("image/webp");
  expect(gotThumb.thumbnail?.status).toBe(BlobThumbnailStatus.READY);

  const delThumb = clients.thumbnails.deleteBlobThumbnail({
    storageKey: "proto/test-blob",
  });
  expect(delThumb.deleted).toBe(true);

  const needThumbs = clients.thumbnails.listBlobsNeedingThumbnails({
    limit: 5,
  });
  expect(needThumbs.totalCount).toBe(0n);

  const slices = clients.slices.listSliceRevisions({});
  expect(slices.revisions.length).toBeGreaterThanOrEqual(8);
  expect(slices.revisions.map((entry) => entry.slice)).toContain("explorer");

  const billing = clients.billing.resolveBillingView({
    billing: {
      activeMemberCount: 1n,
      assignedSeatCount: 1n,
      assignedUserIds: ["u-1"],
      canCancelDirectly: true,
      currentUserHasSyncSeat: true,
      organizationId: "org-proto-1",
      seatCount: 5n,
      status: OrganizationBillingStatus.ACTIVE,
      subscriptionSource: OrganizationBillingSubscriptionSource.STRIPE,
    },
    nowMs: 1_775_520_000_000n,
  });
  expect(billing.isActive).toBe(true);
  expect(billing.canSync).toBe(true);
  expect(billing.phase).toBe(OrganizationBillingPhaseKind.ACTIVE);

  // Binary Protobuf backup export + inspect + streaming export/abort (zero base64).
  const exported = clients.backup.exportBackup({
    allowUnencrypted: false,
    includeBlobs: false,
    kdfIterations: 1_000,
    password: "proto-transport-backup-pw",
  });
  expect(exported.archive.byteLength).toBeGreaterThan(56);
  const inspected = clients.backup.inspectBackup({
    archive: exported.archive,
    password: "proto-transport-backup-pw",
  });
  expect(inspected.encrypted).toBe(true);
  expect(inspected.version).toBe(19);
  const restored = clients.backup.restoreBackup({
    allowUnencrypted: false,
    archive: exported.archive,
    password: "proto-transport-backup-pw",
  });
  expect(restored.tableCount).toBe(inspected.tableCount);

  const streamBegin = clients.backup.beginBackupExport({
    allowUnencrypted: true,
    chunkSizeBytes: 1024,
    includeBlobs: false,
  });
  expect(streamBegin.chunkCount).toBeGreaterThanOrEqual(1);
  const firstChunk = clients.backup.readBackupExportChunk({
    chunkIndex: 0,
    sessionId: streamBegin.sessionId,
  });
  expect(firstChunk.byteLength).toBe(firstChunk.data.byteLength);
  expect(
    clients.backup.abortBackupSession({ sessionId: streamBegin.sessionId })
      .aborted,
  ).toBe(true);

  const deleted = clients.blobs.deleteBlob({ storageKey: "proto/test-blob" });
  expect(deleted.deleted).toBe(true);
  expect(
    clients.blobs.readBlob({ storageKey: "proto/test-blob" }).data,
  ).toBeUndefined();

  const cleared = clients.system.clearSession({});
  expect(cleared.cleared).toBe(true);

  // Empty wire frame returns an encoded RpcResponse error without crashing.
  expect(transport.dispatch(new Uint8Array(0)).byteLength).toBeGreaterThan(0);

  return clients;
}

describe("stateful engine Protobuf binary transport (WASM & native parity)", () => {
  test("EngineWasmHost.protoTransport executes all stateful engine services live", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const wasmModule = new WebAssembly.Module(wasmBytes);
    const db = new Database(":memory:");
    const host = createEngineWasmHost({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      nowMs: () => 1_775_520_000_000,
      wasmModule,
    });
    try {
      assertProtoRoundTrip(
        host.protoTransport(),
        host.version(),
        () => host.getDatabaseCharacteristics().tableCount,
      );
    } finally {
      host.dispose();
      db.close();
    }
    expect(() => host.callRawProto(new Uint8Array(0))).toThrow();
  });

  test("EngineWasmHost.callRawProto poisons the host with EngineWasmTrappedError on host import trap", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const wasmModule = new WebAssembly.Module(wasmBytes);
    const db = new Database(":memory:");
    let trapNowMs = false;
    const host = createEngineWasmHost({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      nowMs: () => {
        if (trapNowMs) {
          throw new Error("simulated wasm host nowMs trap");
        }
        return 1_775_520_000_000;
      },
      wasmModule,
    });
    try {
      const clients = createEngineProtoClients(host.protoTransport());
      trapNowMs = true;
      expect(() => clients.system.migrateSchema({})).toThrow(
        EngineWasmTrappedError,
      );
      expect(host.state.status).toBe("disposed");
    } finally {
      host.dispose();
      db.close();
    }
  });

  test("NativeEngineHost.protoTransport matches WASM across all stateful engine services", () => {
    const host = openNativeMemoryEngine({
      runtimePeerSeed: "native-proto-parity-seed",
    });
    try {
      assertProtoRoundTrip(
        host.protoTransport(),
        host.version(),
        () => host.getDatabaseCharacteristics().tableCount,
      );
    } finally {
      host.close();
    }
    expect(() => host.callRawProto(new Uint8Array(0))).toThrow();
  });
});
