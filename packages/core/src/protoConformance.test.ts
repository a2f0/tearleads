import { describe, expect, test } from "bun:test";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  createEngineProtoClients,
  DocumentSessionCommitMode,
  type EngineProtoClients,
  TextSpliceEncoding,
} from "./engine-proto/engineProtoClients";
import {
  captureCoreErrorCode,
  openMemoryEngineWasmHost,
} from "./engine-wasm/engineWasm.testUtils";
import { createCoreServiceClient } from "./generated/tearleads/core/v1/core_client";
import { createHashServiceClient } from "./generated/tearleads/core/v1/hash_client";
import { createPqcServiceClient } from "./generated/tearleads/core/v1/pqc_client";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { createNativeCoreTransport, openNativeMemoryEngine } from "./native";
import type { CoreWasmTransport } from "./transport";

function hexBytes(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function runStatelessConformance(transport: CoreWasmTransport) {
  const core = createCoreServiceClient(transport);
  const pqc = createPqcServiceClient(transport);
  const hash = createHashServiceClient(transport);

  expect(core.ping({ message: "ts-proto-conformance" }).message).toBe(
    "ts-proto-conformance",
  );

  const keypair = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x5a) });
  const msg = new TextEncoder().encode("conformance-ml-dsa-87");
  const context = new TextEncoder().encode("tearleads-ts-conf");
  const signed = pqc.mlDsa87Sign({
    context,
    deterministic: true,
    message: msg,
    randomness: new Uint8Array(0),
    secretKey: keypair.secretKey,
  });
  expect(
    pqc.mlDsa87Verify({
      context,
      message: msg,
      publicKey: keypair.publicKey,
      signature: signed.signature,
    }).valid,
  ).toBe(true);
  expect(
    pqc.mlDsa87Verify({
      context,
      message: new TextEncoder().encode("tampered"),
      publicKey: keypair.publicKey,
      signature: signed.signature,
    }).valid,
  ).toBe(false);

  const digest = hash.sha256({ data: msg }).digest;
  return {
    digestHex: hexBytes(digest),
    publicKeyHex: hexBytes(keypair.publicKey),
    signatureHex: hexBytes(signed.signature),
  };
}

function runStatefulCrudSessionAndSlices(transport: CoreWasmTransport): {
  readonly clients: EngineProtoClients;
  readonly finalText: string;
} {
  const clients = createEngineProtoClients(transport);
  clients.system.migrateSchema({});

  const ctr = clients.containers.upsertContainer({
    displayName: "Conformance Space",
    effectiveAccessLevel: "write",
    id: "ctr-ts-conf",
    organizationId: "org-ts-conf",
  });
  expect(ctr.id).toBe("ctr-ts-conf");

  const saved = clients.documents.saveDocument({
    containerId: "ctr-ts-conf",
    documentId: "srv-ts-conf",
    effectiveAccessLevel: "write",
    localId: "doc-ts-conf",
    organizationId: "org-ts-conf",
    runtimePeerSeed: "ts-conf-seed",
    text: "TS Conformance\n\nAlpha line.",
  });
  expect(saved.localId).toBe("doc-ts-conf");

  const opened = clients.sessions.openDocumentSession({
    containerId: "ctr-ts-conf",
    effectiveAccessLevel: "write",
    localId: "doc-ts-conf",
    organizationId: "org-ts-conf",
    runtimePeerSeed: "ts-conf-seed",
  });
  expect(opened.snapshot?.text).toBe("TS Conformance\n\nAlpha line.");

  const spliced = clients.sessions.applyDocumentSessionEdit({
    localId: "doc-ts-conf",
    operation: {
      case: "editOperation",
      value: {
        commitMode: DocumentSessionCommitMode.IMMEDIATE,
        edit: {
          edit: {
            case: "spliceText",
            value: {
              deleteLen: 5n,
              encoding: TextSpliceEncoding.UNICODE,
              insert: "Beta",
              pos: 16n,
            },
          },
        },
      },
    },
  });
  expect(spliced.snapshot?.text).toBe("TS Conformance\n\nBeta line.");

  const closed = clients.sessions.closeDocumentSession({
    discardUnsaved: false,
    localId: "doc-ts-conf",
  });
  expect(closed.closed).toBe(true);

  const explorer = clients.slices.getSliceSnapshot({
    params: {
      case: "explorer",
      value: {
        containerId: "ctr-ts-conf",
        limit: 20,
        organizationId: "org-ts-conf",
      },
    },
  });
  expect(explorer.state.case).toBe("explorer");
  if (explorer.state.case === "explorer") {
    expect(explorer.state.value.containers.map((c) => c.id)).toContain(
      "ctr-ts-conf",
    );
    expect(explorer.state.value.documents.map((d) => d.localId)).toContain(
      "doc-ts-conf",
    );
  }

  expect(
    captureCoreErrorCode(() =>
      clients.containers.upsertContainer({
        id: "",
        organizationId: "org-ts-conf",
      }),
    ),
  ).toBe(ErrorCode.INVALID_ARGUMENT);
  expect(
    captureCoreErrorCode(() =>
      clients.documents.readDocument({ localId: "no-such-doc" }),
    ),
  ).toBe(ErrorCode.NOT_FOUND);
  // Extension 50001 (`require_well_formed`) rejects lone UTF-16 surrogates pre-FFI.
  expect(
    captureCoreErrorCode(() =>
      clients.documents.readDocument({ localId: "bad\uD800doc" }),
    ),
  ).toBe(ErrorCode.INVALID_ARGUMENT);

  const read = clients.documents.readDocument({ localId: "doc-ts-conf" });
  return { clients, finalText: read.text };
}

function exportStreamingArchive(
  clients: EngineProtoClients,
  blobPayload: Uint8Array,
  blobSha256: string,
  password: string,
): { readonly chunks: readonly Uint8Array[]; readonly totalBytes: bigint } {
  clients.blobs.writeBlob({
    data: blobPayload,
    storageKey: "conf/stream-blob",
  });
  clients.documents.saveDocument({
    attachments: [
      {
        byteLength: BigInt(blobPayload.byteLength),
        contentSha256: blobSha256,
        mimeType: "application/octet-stream",
        name: "payload.bin",
        slotId: "slot-conf",
        storageKey: "conf/stream-blob",
      },
    ],
    containerId: "ctr-ts-conf",
    localId: "doc-ts-conf",
    organizationId: "org-ts-conf",
    runtimePeerSeed: "ts-conf-seed",
    text: "TS Conformance\n\nCross-runtime backup payload.",
  });

  const begin = clients.backup.beginBackupExport({
    allowUnencrypted: false,
    chunkSizeBytes: 1024,
    includeBlobs: true,
    kdfIterations: 1_000,
    password,
  });
  expect(begin.chunkCount).toBeGreaterThanOrEqual(1);
  const chunks: Uint8Array[] = [];
  for (let idx = 0; idx < begin.chunkCount; idx += 1) {
    const chunk = clients.backup.readBackupExportChunk({
      chunkIndex: idx,
      sessionId: begin.sessionId,
    });
    chunks.push(chunk.data);
  }
  const finished = clients.backup.finishBackupExport({
    sessionId: begin.sessionId,
  });
  expect(finished.completed).toBe(true);
  return { chunks, totalBytes: finished.totalBytes };
}

function restoreAndVerifyStreamingArchive(
  dstClients: EngineProtoClients,
  chunks: readonly Uint8Array[],
  totalBytes: bigint,
  password: string,
  expectedBlob: Uint8Array,
): void {
  dstClients.system.migrateSchema({});
  const begin = dstClients.backup.beginBackupRestore({
    allowUnencrypted: false,
    password,
    totalBytes,
  });
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx];
    if (!chunk) {
      throw new Error(`Missing backup export chunk at index ${idx}`);
    }
    dstClients.backup.appendBackupRestoreChunk({
      chunkIndex: idx,
      data: chunk,
      sessionId: begin.sessionId,
    });
  }
  const restored = dstClients.backup.finishBackupRestore({
    password,
    sessionId: begin.sessionId,
  });
  expect(restored.restoredBlobCount).toBe(1n);
  expect(
    dstClients.documents.readDocument({ localId: "doc-ts-conf" }).text,
  ).toBe("TS Conformance\n\nCross-runtime backup payload.");
  expect(
    dstClients.blobs.readBlob({ storageKey: "conf/stream-blob" }).data,
  ).toEqual(expectedBlob);
}

describe("Protobuf & ABI conformance parity (WASM <-> Native)", () => {
  test("stateless CoreService, PqcService, and HashService match byte-for-byte across WASM and Native", async () => {
    const wasmTransport = await loadLocalWasmTransport();
    const nativeTransport = createNativeCoreTransport();
    expect(runStatelessConformance(wasmTransport)).toEqual(
      runStatelessConformance(nativeTransport),
    );
  });

  test("stateful CRUD, editing sessions, slices, and cross-runtime streaming .tbu restore match identically", async () => {
    let wasmA: Awaited<ReturnType<typeof openMemoryEngineWasmHost>> | undefined;
    let wasmB: Awaited<ReturnType<typeof openMemoryEngineWasmHost>> | undefined;
    let nativeA: ReturnType<typeof openNativeMemoryEngine> | undefined;
    let nativeB: ReturnType<typeof openNativeMemoryEngine> | undefined;
    try {
      wasmA = await openMemoryEngineWasmHost();
      nativeA = openNativeMemoryEngine({
        runtimePeerSeed: "ts-conf-native-a",
      });
      wasmB = await openMemoryEngineWasmHost();
      nativeB = openNativeMemoryEngine({
        runtimePeerSeed: "ts-conf-native-b",
      });
      const wasmState = runStatefulCrudSessionAndSlices(
        wasmA.host.protoTransport(),
      );
      const nativeState = runStatefulCrudSessionAndSlices(
        nativeA.protoTransport(),
      );
      expect(wasmState.finalText).toBe(nativeState.finalText);

      const blobPayload = new TextEncoder().encode(
        "cross-runtime-tbu-v19-encrypted-blob-bytes",
      );
      const blobSha256 = new Bun.CryptoHasher("sha256")
        .update(blobPayload)
        .digest("hex");
      const password = "cross-runtime-conformance-pw";

      // WASM streaming export -> Native streaming restore.
      const fromWasm = exportStreamingArchive(
        wasmState.clients,
        blobPayload,
        blobSha256,
        password,
      );
      restoreAndVerifyStreamingArchive(
        createEngineProtoClients(nativeB.protoTransport()),
        fromWasm.chunks,
        fromWasm.totalBytes,
        password,
        blobPayload,
      );

      // Native streaming export -> WASM streaming restore.
      const fromNative = exportStreamingArchive(
        nativeState.clients,
        blobPayload,
        blobSha256,
        password,
      );
      restoreAndVerifyStreamingArchive(
        createEngineProtoClients(wasmB.host.protoTransport()),
        fromNative.chunks,
        fromNative.totalBytes,
        password,
        blobPayload,
      );
    } finally {
      wasmA?.close();
      wasmB?.close();
      nativeA?.close();
      nativeB?.close();
    }
  });
});
