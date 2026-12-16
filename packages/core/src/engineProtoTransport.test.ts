import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import { decodeDatabaseCharacteristics } from "./engineQueryDecoders";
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
import { decodeVersionInfo, unwrapEnvelope } from "./engineWasmDecoders";
import {
  assertBoundedPayload,
  assertStreamChunkBounds,
} from "./engineWasmState";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { openNativeMemoryEngine } from "./native";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

function assertProtoRoundTrip(
  transport: CoreWasmTransport,
  expectedVersion: {
    readonly version: string;
    readonly schemaVersion: number;
    readonly tableCount: number;
  },
  getTableCount: () => number,
): EngineProtoClients {
  const clients = createEngineProtoClients(transport);

  expect(transport.coreVersion()).toBe(expectedVersion.version);

  const ver = clients.system.getVersion({});
  expect(ver.version).toBe(expectedVersion.version);
  expect(ver.schemaVersion).toBe(expectedVersion.schemaVersion);
  expect(ver.tableCount).toBe(expectedVersion.tableCount);
  expect(ver.registeredKinds).toContain("note");

  const mig = clients.system.migrateSchema({});
  expect(mig.schemaVersion).toBe(ver.schemaVersion);
  expect(mig.tableCount).toBe(ver.tableCount);

  const stats = clients.system.getDatabaseCharacteristics({});
  expect(stats.tableCount).toBe(getTableCount());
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

  test("NativeEngineHost.protoTransport matches WASM and raw JSON across all stateful services", () => {
    const host = openNativeMemoryEngine({
      runtimePeerSeed: "native-proto-parity-seed",
    });
    try {
      const jsonVer = decodeVersionInfo(
        unwrapEnvelope(
          JSON.parse(host.callRawJson('{"method":"version","params":{}}')),
        ),
      );
      assertProtoRoundTrip(host.protoTransport(), jsonVer, () => {
        const jsonStats = decodeDatabaseCharacteristics(
          unwrapEnvelope(
            JSON.parse(
              host.callRawJson(
                '{"method":"getDatabaseCharacteristics","params":{}}',
              ),
            ),
          ),
        );
        return jsonStats.tableCount;
      });
    } finally {
      host.close();
    }
    expect(() => host.callRawProto(new Uint8Array(0))).toThrow();
  });

  test("host.listBlobInfo maps sorting, references, and nullable fields over Protobuf", () => {
    const host = openNativeMemoryEngine({
      runtimePeerSeed: "native-blob-info-seed",
    });
    try {
      host.migrateSchema();
      host.upsertContainer({
        displayName: "Files",
        id: "ctr-files",
        organizationId: "org-files",
      });
      const small = new Uint8Array(64).fill(1);
      const large = new Uint8Array(256).fill(2);
      host.writeBlob("blob-small", small);
      host.writeBlob("blob-large", large);
      const shaSmall = new Bun.CryptoHasher("sha256")
        .update(small)
        .digest("hex");
      const shaLarge = new Bun.CryptoHasher("sha256")
        .update(large)
        .digest("hex");
      host.saveDocument({
        attachments: [
          {
            byteLength: small.byteLength,
            contentSha256: shaSmall,
            mimeType: "image/png",
            name: "small.png",
            slotId: "s1",
            storageKey: "blob-small",
          },
          {
            blobId: "remote-blob-large",
            byteLength: large.byteLength,
            contentSha256: shaLarge,
            mimeType: "application/pdf",
            name: "large.pdf",
            slotId: "s2",
            storageKey: "blob-large",
          },
        ],
        containerId: "ctr-files",
        localId: "doc-files",
        organizationId: "org-files",
        text: "files",
      });

      const bySizeAsc = host.listBlobInfo({
        sort: { direction: "asc", key: "byteLength" },
      });
      expect(bySizeAsc.totalCount).toBe(2);
      expect(bySizeAsc.rows.map((r) => r.storageKey)).toEqual([
        "blob-small",
        "blob-large",
      ]);
      expect(bySizeAsc.rows[0]?.blobId).toBeNull();
      expect(bySizeAsc.rows[0]?.references[0]?.attachmentKind).toBe("pending");
      expect(bySizeAsc.rows[1]?.blobId).toBe("remote-blob-large");
      expect(bySizeAsc.rows[1]?.references[0]?.attachmentKind).toBe("local");

      const bySizeDesc = host.listBlobInfo({
        sort: { direction: "desc", key: "byteLength" },
      });
      expect(bySizeDesc.rows.map((r) => r.storageKey)).toEqual([
        "blob-large",
        "blob-small",
      ]);

      const byMimeAsc = host.listBlobInfo({
        sort: { direction: "asc", key: "mimeType" },
      });
      expect(byMimeAsc.rows.map((r) => r.storageKey)).toEqual([
        "blob-large",
        "blob-small",
      ]);

      const byUpdatedDesc = host.listBlobInfo({
        limit: 1,
        offset: 0,
        sort: { direction: "desc", key: "updated" },
      });
      expect(byUpdatedDesc.totalCount).toBe(2);
      expect(byUpdatedDesc.rows).toHaveLength(1);
    } finally {
      host.close();
    }
  });

  test("toOptionalBigInt and toOptionalUint32 reject out-of-range inputs with INVALID_ARGUMENT", () => {
    const badBigInts: ReadonlyArray<[number, boolean]> = [
      [-1, true],
      [1.5, false],
      [Number.NaN, false],
      [Number.POSITIVE_INFINITY, true],
    ];
    for (const [value, nonNeg] of badBigInts) {
      let caught: unknown;
      try {
        toOptionalBigInt(value, "totalBytes", nonNeg);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      expect((caught as TearleadsCoreError).code).toBe(
        ErrorCode.INVALID_ARGUMENT,
      );
    }
    expect(toOptionalBigInt(-5, "offset", false)).toBe(-5n);

    for (const badU32 of [-1, 1.5, Number.NaN, 2 ** 32]) {
      let caught: unknown;
      try {
        toOptionalUint32(badU32, "limit");
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      expect((caught as TearleadsCoreError).code).toBe(
        ErrorCode.INVALID_ARGUMENT,
      );
    }
    expect(toOptionalUint32(0, "limit")).toBe(0);
    expect(toOptionalUint32(0xffff_ffff, "limit")).toBe(0xffff_ffff);

    let chunkErr: unknown;
    try {
      assertStreamChunkBounds(new Uint8Array(0));
    } catch (err: unknown) {
      chunkErr = err;
    }
    expect(chunkErr).toBeInstanceOf(TearleadsCoreError);
    expect((chunkErr as TearleadsCoreError).code).toBe(
      ErrorCode.INVALID_ARGUMENT,
    );

    let payloadErr: unknown;
    try {
      assertBoundedPayload(
        { byteLength: 256 * 1024 * 1024 + 1 } as Uint8Array,
        "blob payload",
      );
    } catch (err: unknown) {
      payloadErr = err;
    }
    expect(payloadErr).toBeInstanceOf(TearleadsCoreError);
    expect((payloadErr as TearleadsCoreError).code).toBe(
      ErrorCode.INVALID_ARGUMENT,
    );
  });
});
