import { describe, expect, test } from "bun:test";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  BulkCryptoBackend,
  createClientEngineServiceClient,
  createViewModelServiceClient,
  KeyMaterialStorage,
  SliceId,
  StorageBackend,
  TargetPlatform,
} from "./index";

describe("@tearleads/core client engine and ViewModel workspace services", () => {
  test("ClientEngineService reports ports and resolves platform capability profiles", async () => {
    const transport = await loadLocalWasmTransport();
    const client = createClientEngineServiceClient(transport);

    const info = client.getEngineInfo({});
    expect(info.engineAbiVersion).toBe(1);
    expect(info.supportedPorts).toEqual([
      "StoragePort",
      "HttpPort",
      "WebSocketPort",
      "ClockPort",
      "RngPort",
      "BulkCryptoPort",
      "HostCapabilityPort",
    ]);

    const web = client.evaluateCapabilities({
      capabilities: {
        targetPlatform: TargetPlatform.WEB,
        keyMaterialStorage: KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY,
        fileSaver: true,
        directCheckout: true,
        printingEnabled: true,
      },
    });
    expect(web.valid).toBe(true);
    expect(web.resolvedStorageBackend).toBe(StorageBackend.OPFS_WORKER);
    expect(web.resolvedBulkCryptoBackend).toBe(BulkCryptoBackend.WEB_CRYPTO);
    expect(web.requiresWebCryptoBulkAead).toBe(true);
    expect(web.supportsNativeDirectIo).toBe(false);
    expect(web.warnings).toEqual([]);

    const native = client.evaluateCapabilities({
      capabilities: {
        targetPlatform: TargetPlatform.NATIVE,
        storageBackend: StorageBackend.NATIVE_SQLITE,
        bulkCryptoBackend: BulkCryptoBackend.NATIVE_RUST,
        keyMaterialStorage: KeyMaterialStorage.NATIVE_KEYCHAIN,
        persistentStorage: true,
        fileSaver: true,
        fileViewer: true,
        passwordKeychain: true,
        scanner: true,
        purchases: true,
        nativeCacheClear: true,
      },
    });
    expect(native.valid).toBe(true);
    expect(native.requiresWebCryptoBulkAead).toBe(false);
    expect(native.supportsNativeDirectIo).toBe(true);
    expect(native.warnings).toEqual([]);
  });

  test("ViewModelService partitions slice revisions per session and disposes cleanly", async () => {
    const transport = await loadLocalWasmTransport();
    const viewmodels = createViewModelServiceClient(transport);

    const session = viewmodels.createViewModelSession({
      scopeKey: "db-1:fp-1:epoch-1",
    });
    try {
      expect(session.sessionId).toBeGreaterThan(0n);
      expect(session.revisions).toHaveLength(10);
      expect(session.revisions.every((entry) => entry.revision === 0n)).toBe(
        true,
      );

      const touched = viewmodels.touchSlices({
        sessionId: session.sessionId,
        slices: [SliceId.SYNC_QUEUES, SliceId.SYNC_QUEUES, SliceId.EXPLORER],
      });
      expect(touched.dirtyRevisions).toEqual([
        {
          $typeName: "tearleads.viewmodels.v1.SliceRevision",
          slice: SliceId.EXPLORER,
          revision: 1n,
        },
        {
          $typeName: "tearleads.viewmodels.v1.SliceRevision",
          slice: SliceId.SYNC_QUEUES,
          revision: 1n,
        },
      ]);

      const listed = viewmodels.listSliceRevisions({
        sessionId: session.sessionId,
      });
      const bySlice = new Map(
        listed.revisions.map((entry) => [entry.slice, entry.revision]),
      );
      expect(bySlice.get(SliceId.EXPLORER)).toBe(1n);
      expect(bySlice.get(SliceId.SYNC_QUEUES)).toBe(1n);
      expect(bySlice.get(SliceId.RUNTIME)).toBe(0n);
      expect(bySlice.get(SliceId.CONTACTS)).toBe(0n);
    } finally {
      const disposed = viewmodels.disposeViewModelSession({
        sessionId: session.sessionId,
      });
      expect(disposed.disposed).toBe(true);
    }
  });
});
