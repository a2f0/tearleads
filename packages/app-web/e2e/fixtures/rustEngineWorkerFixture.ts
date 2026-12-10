import { createCoLocatedRustBlobStore } from "@tearleads/client-sdk";
import {
  type CoLocatedRustEngineCommand,
  type CoLocatedRustLeaderChangeEvent,
  createBrowserRustEngineCoordinator,
  deriveOpfsBlobScopeDirName,
  OPFS_BLOB_STORE_ROOT_DIR,
} from "@tearleads/client-sdk/sqlite";

const params = new URLSearchParams(globalThis.location.search);
const dbName = params.get("db") ?? "e2e-rust-engine";
const scopeKey = params.get("scope") ?? "e2e-rust-scope";
const key = params.get("key") ?? "a".repeat(64);
const tabId = params.get("tab") ?? crypto.randomUUID();
const runtimePeerSeed = params.get("peer") ?? "e2e-stable-peer-seed";

const invalidations: string[][] = [];
const leaderChanges: CoLocatedRustLeaderChangeEvent[] = [];
const states: string[] = [];

const coordinator = createBrowserRustEngineCoordinator({
  onInvalidateSlices(sliceKeys) {
    invalidations.push([...sliceKeys]);
  },
  onLeaderChange(event) {
    leaderChanges.push(event);
  },
  onStateChange(next) {
    states.push(next.status);
    if (next.status === "leader" || next.status === "follower") {
      document
        .querySelector("output")
        ?.replaceChildren(`Rust engine ${next.status}`);
    } else if (next.status === "failed") {
      document
        .querySelector("output")
        ?.replaceChildren(`Rust engine failed: ${next.reason}`);
    }
  },
  openOptions: {
    cipher: "chacha20",
    dbName,
    key,
    persistence: "opfs-sahpool",
    runtimePeerSeed,
    scopeKey,
  },
  tabId,
});

const blobStore = createCoLocatedRustBlobStore(coordinator, {
  namespace: "e2e-attachments",
});

async function inspectRawOpfsBlobPack(targetScope: string): Promise<{
  readonly totalBytes: number;
  readonly decodedLatin1: string;
}> {
  const root = await navigator.storage.getDirectory();
  const blobsRoot = await root.getDirectoryHandle(OPFS_BLOB_STORE_ROOT_DIR);
  const scopeDir = await blobsRoot.getDirectoryHandle(
    await deriveOpfsBlobScopeDirName(targetScope),
  );
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (const name of ["blobs-0.pack", "blobs-1.pack"]) {
    try {
      const fh = await scopeDir.getFileHandle(name);
      const file = await fh.getFile();
      const buf = new Uint8Array(await file.arrayBuffer());
      chunks.push(buf);
      totalBytes += buf.byteLength;
    } catch {
      // Ignore absent pack file.
    }
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return {
    decodedLatin1: new TextDecoder("latin1").decode(merged),
    totalBytes,
  };
}

const fixtureApi = {
  blobDelete: (storageKey: string) => blobStore.deleteBytes(storageKey),
  blobReadRange: async (
    storageKey: string,
    offset: number,
    byteLength: number,
  ): Promise<string | null> => {
    const source = await blobStore.openByteSource(storageKey);
    if (!source) {
      return null;
    }
    return new TextDecoder().decode(await source.read(offset, byteLength));
  },
  blobWriteText: (storageKey: string, text: string) =>
    blobStore.writeBytes(storageKey, new TextEncoder().encode(text)),
  close: () => coordinator.close(),
  deleteDatabase: () => coordinator.deleteDatabase(),
  execute: (command: CoLocatedRustEngineCommand) =>
    coordinator.execute(command),
  getInvalidations: () => invalidations.map((entry) => [...entry]),
  getLeaderChanges: () => [...leaderChanges],
  getState: () => coordinator.getState(),
  getStates: () => [...states],
  inspectRawOpfsBlobPack,
  tabId,
};

Reflect.set(globalThis, "__tearleadsRustEngineFixture", fixtureApi);
coordinator.start();
