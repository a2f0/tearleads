import { describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ErrorCode,
  RpcRequestSchema,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import { createEngineBillingServiceClient } from "./generated/tearleads/engine/billing/v1/billing_client";
import {
  OrganizationBillingPhaseKind,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
  ResolveBillingViewRequestSchema,
  ResolveBillingViewResponseSchema,
} from "./generated/tearleads/engine/billing/v1/billing_pb";
import { createEngineBackupServiceClient } from "./generated/tearleads/engine/v1/backup_client";
import {
  ExportBackupRequestSchema,
  ExportBackupResponseSchema,
} from "./generated/tearleads/engine/v1/backup_pb";
import { createEngineBlobServiceClient } from "./generated/tearleads/engine/v1/blobs_client";
import {
  BlobInfoAttachmentKind,
  BlobInfoSortDirection,
  BlobInfoSortKey,
  ListBlobInfoRequestSchema,
  ListBlobInfoResponseSchema,
  ReadBlobRequestSchema,
  ReadBlobResponseSchema,
  WriteBlobRequestSchema,
  WriteBlobResponseSchema,
} from "./generated/tearleads/engine/v1/blobs_pb";
import { createEngineSliceServiceClient } from "./generated/tearleads/engine/v1/slices_client";
import { ListSliceRevisionsResponseSchema } from "./generated/tearleads/engine/v1/slices_pb";
import { createEngineSystemServiceClient } from "./generated/tearleads/engine/v1/system_client";
import {
  GetVersionResponseSchema,
  InstallBlobKeyRequestSchema,
  InstallBlobKeyResponseSchema,
} from "./generated/tearleads/engine/v1/system_pb";
import { createEngineThumbnailServiceClient } from "./generated/tearleads/engine/v1/thumbnails_client";
import {
  BlobThumbnailStatus,
  RecordBlobThumbnailRequestSchema,
  RecordBlobThumbnailResponseSchema,
} from "./generated/tearleads/engine/v1/thumbnails_pb";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

function encodeOkResponse(payload: Uint8Array): Uint8Array {
  return toBinary(
    RpcResponseSchema,
    create(RpcResponseSchema, {
      result: { case: "payload", value: payload },
    }),
  );
}

describe("generated tearleads.engine.v1 TypeScript clients", () => {
  test("encode typed requests and decode detached responses over CoreWasmTransport", () => {
    const calls: string[] = [];
    const transport: CoreWasmTransport = {
      coreVersion: () => "0.1.0",
      dispatch(requestBytes) {
        const req = fromBinary(RpcRequestSchema, requestBytes);
        calls.push(req.method);
        switch (req.method) {
          case "tearleads.engine.v1.EngineSystemService/GetVersion":
            return encodeOkResponse(
              toBinary(
                GetVersionResponseSchema,
                create(GetVersionResponseSchema, {
                  registeredKinds: ["note", "contact"],
                  schemaVersion: 2,
                  tableCount: 76,
                  version: "0.1.0",
                }),
              ),
            );
          case "tearleads.engine.v1.EngineSystemService/InstallBlobKey": {
            const parsed = fromBinary(InstallBlobKeyRequestSchema, req.payload);
            expect(parsed.blobKey.byteLength).toBe(32);
            expect(parsed.blobNamespace).toBe("ns-1");
            expect(parsed.allowLocalSeeding).toBe(false);
            return encodeOkResponse(
              toBinary(
                InstallBlobKeyResponseSchema,
                create(InstallBlobKeyResponseSchema, { installed: true }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineBlobService/WriteBlob": {
            const parsed = fromBinary(WriteBlobRequestSchema, req.payload);
            expect(parsed.storageKey).toBe("blob-1");
            return encodeOkResponse(
              toBinary(
                WriteBlobResponseSchema,
                create(WriteBlobResponseSchema, {
                  byteLength: BigInt(parsed.data.byteLength),
                  storageKey: parsed.storageKey,
                }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineBlobService/ReadBlob": {
            const parsed = fromBinary(ReadBlobRequestSchema, req.payload);
            return encodeOkResponse(
              toBinary(
                ReadBlobResponseSchema,
                create(ReadBlobResponseSchema, {
                  data: new Uint8Array([1, 2, 3, 4]),
                  storageKey: parsed.storageKey,
                }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineBlobService/ListBlobInfo": {
            const parsed = fromBinary(ListBlobInfoRequestSchema, req.payload);
            expect(parsed.sort?.key).toBe(BlobInfoSortKey.BYTE_LENGTH);
            expect(parsed.sort?.direction).toBe(BlobInfoSortDirection.ASC);
            return encodeOkResponse(
              toBinary(
                ListBlobInfoResponseSchema,
                create(ListBlobInfoResponseSchema, {
                  rows: [
                    {
                      byteLength: 128n,
                      documentCount: 1n,
                      key: "storage:blob-1",
                      referenceCount: 1n,
                      references: [
                        {
                          attachmentKind: BlobInfoAttachmentKind.PENDING,
                          byteLength: 128n,
                          localId: "doc-1",
                          slotId: "slot-1",
                          storageKey: "blob-1",
                        },
                      ],
                      storageKey: "blob-1",
                    },
                  ],
                  totalCount: 1n,
                }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineThumbnailService/RecordBlobThumbnail": {
            const parsed = fromBinary(
              RecordBlobThumbnailRequestSchema,
              req.payload,
            );
            expect(parsed.status).toBe(BlobThumbnailStatus.READY);
            return encodeOkResponse(
              toBinary(
                RecordBlobThumbnailResponseSchema,
                create(RecordBlobThumbnailResponseSchema, {
                  mimeType: parsed.mimeType,
                  status: parsed.status,
                  storageKey: parsed.storageKey,
                }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineSliceService/ListSliceRevisions":
            return encodeOkResponse(
              toBinary(
                ListSliceRevisionsResponseSchema,
                create(ListSliceRevisionsResponseSchema, {
                  revisions: [{ revision: 3n, slice: "explorer" }],
                }),
              ),
            );
          case "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView": {
            const parsed = fromBinary(
              ResolveBillingViewRequestSchema,
              req.payload,
            );
            expect(parsed.billing?.organizationId).toBe("org-1");
            return encodeOkResponse(
              toBinary(
                ResolveBillingViewResponseSchema,
                create(ResolveBillingViewResponseSchema, {
                  assignedSeatCount: 1n,
                  canCancelDirectly: true,
                  canSync: true,
                  currentUserHasSyncSeat: true,
                  isActive: true,
                  phase: OrganizationBillingPhaseKind.ACTIVE,
                  seatCount: 5n,
                  status: OrganizationBillingStatus.ACTIVE,
                  subscriptionSource:
                    OrganizationBillingSubscriptionSource.STRIPE,
                }),
              ),
            );
          }
          case "tearleads.engine.v1.EngineBackupService/ExportBackup": {
            const parsed = fromBinary(ExportBackupRequestSchema, req.payload);
            expect(parsed.password).toBe("pw-1");
            return encodeOkResponse(
              toBinary(
                ExportBackupResponseSchema,
                create(ExportBackupResponseSchema, {
                  archive: new Uint8Array([0x54, 0x42, 0x55]),
                  blobBytes: 0n,
                  blobCount: 0n,
                  fileName: "test.tbu",
                  rowCount: 2n,
                  tableCount: 1n,
                }),
              ),
            );
          }
          default:
            return toBinary(
              RpcResponseSchema,
              create(RpcResponseSchema, {
                result: {
                  case: "error",
                  value: {
                    code: ErrorCode.UNIMPLEMENTED,
                    message: `unknown ${req.method}`,
                  },
                },
              }),
            );
        }
      },
    };

    const system = createEngineSystemServiceClient(transport);
    const blobs = createEngineBlobServiceClient(transport);
    const thumbnails = createEngineThumbnailServiceClient(transport);
    const slices = createEngineSliceServiceClient(transport);
    const billing = createEngineBillingServiceClient(transport);
    const backup = createEngineBackupServiceClient(transport);

    const ver = system.getVersion({});
    expect(ver.tableCount).toBe(76);
    expect(ver.registeredKinds).toEqual(["note", "contact"]);

    const key = new Uint8Array(32).fill(7);
    expect(
      system.installBlobKey({
        allowLocalSeeding: false,
        blobKey: key,
        blobNamespace: "ns-1",
      }).installed,
    ).toBe(true);

    const wrote = blobs.writeBlob({
      data: new Uint8Array([9, 8, 7]),
      storageKey: "blob-1",
    });
    expect(wrote.byteLength).toBe(3n);

    // Response bytes are detached onto an isolated ArrayBuffer before zeroization.
    const read = blobs.readBlob({ storageKey: "blob-1" });
    expect(read.data).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(read.data?.buffer.byteLength).toBe(4);

    const info = blobs.listBlobInfo({
      query: "blob-1",
      sort: {
        direction: BlobInfoSortDirection.ASC,
        key: BlobInfoSortKey.BYTE_LENGTH,
      },
    });
    expect(info.totalCount).toBe(1n);
    expect(info.rows[0]?.references[0]?.attachmentKind).toBe(
      BlobInfoAttachmentKind.PENDING,
    );

    const thumb = thumbnails.recordBlobThumbnail({
      mimeType: "image/webp",
      status: BlobThumbnailStatus.READY,
      storageKey: "blob-1",
    });
    expect(thumb.status).toBe(BlobThumbnailStatus.READY);

    const revs = slices.listSliceRevisions({});
    expect(revs.revisions).toEqual([
      expect.objectContaining({ revision: 3n, slice: "explorer" }),
    ]);

    const billingView = billing.resolveBillingView({
      billing: {
        activeMemberCount: 1n,
        assignedSeatCount: 1n,
        assignedUserIds: ["u-1"],
        canCancelDirectly: true,
        currentUserHasSyncSeat: true,
        organizationId: "org-1",
        seatCount: 5n,
        status: OrganizationBillingStatus.ACTIVE,
        subscriptionSource: OrganizationBillingSubscriptionSource.STRIPE,
      },
      nowMs: 1_775_520_000_000n,
    });
    expect(billingView.isActive).toBe(true);
    expect(billingView.canSync).toBe(true);
    expect(billingView.seatCount).toBe(5n);

    const backupRes = backup.exportBackup({
      allowUnencrypted: false,
      password: "pw-1",
    });
    expect(backupRes.archive).toEqual(new Uint8Array([0x54, 0x42, 0x55]));
    expect(backupRes.archive.buffer.byteLength).toBe(3);

    expect(() => system.clearSession({})).toThrow(TearleadsCoreError);
    expect(calls).toHaveLength(10);

    // Lone UTF-16 surrogates are rejected client-side before Protobuf encoding.
    const loneSurrogate = "bad-\uD800-key";
    expect(() =>
      system.installBlobKey({
        allowLocalSeeding: false,
        blobKey: key,
        blobNamespace: loneSurrogate,
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      blobs.writeBlob({
        data: new Uint8Array([1]),
        storageKey: loneSurrogate,
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      thumbnails.getBlobThumbnail({ storageKey: loneSurrogate }),
    ).toThrow(TearleadsCoreError);
    // Nested message fields carrying [(require_well_formed) = true] also fail
    // closed before encoding.
    const badEncryption = {
      blobKey: new Uint8Array(32).fill(7),
      blobNamespace: loneSurrogate,
    };
    expect(() =>
      blobs.writeBlob({
        data: new Uint8Array([1]),
        encryption: badEncryption,
        storageKey: "valid-key",
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      blobs.readBlob({ encryption: badEncryption, storageKey: "valid-key" }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      blobs.deleteBlob({ encryption: badEncryption, storageKey: "valid-key" }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      billing.resolveBillingView({
        billing: {
          organizationId: loneSurrogate,
          status: OrganizationBillingStatus.ACTIVE,
        },
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      backup.exportBackup({
        allowUnencrypted: false,
        password: loneSurrogate,
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      backup.restoreBackup({
        allowUnencrypted: false,
        archive: new Uint8Array([1]),
        trustDomain: loneSurrogate,
      }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      backup.abortBackupSession({ sessionId: loneSurrogate }),
    ).toThrow(TearleadsCoreError);
    expect(() =>
      backup.beginBackupExport({
        allowUnencrypted: true,
        encryption: badEncryption,
      }),
    ).toThrow(TearleadsCoreError);
    expect(calls).toHaveLength(10);
  });
});
