import { describe, expect, test } from "bun:test";
import { SahPoolStepTimeoutError } from "@tearleads/sqlite-worker/sah-pool-hang-timeout";
import {
  createOpfsSahPoolBlobPack,
  type SyncAccessHandleLike,
} from "./opfsSahPoolBlobPack";
import {
  deleteOpfsSahPoolBlobStore,
  deriveOpfsBlobScopeDirName,
  OPFS_BLOB_STORE_ROOT_DIR,
  openOpfsSahPoolBlobStore,
} from "./opfsSahPoolBlobStore";
import { FakeOpfsDir, MemorySyncFile } from "./opfsSahPoolBlobStore.testUtils";

function expectPackOpenFailure(
  active: MemorySyncFile,
  pack0: MemorySyncFile,
  pack1: MemorySyncFile,
  pattern: RegExp,
): void {
  const handles = {
    active: active.createHandle(),
    pack0: pack0.createHandle(),
    pack1: pack1.createHandle(),
  };
  try {
    expect(() => createOpfsSahPoolBlobPack("scope-crc", handles)).toThrow(
      pattern,
    );
  } finally {
    handles.active.close();
    handles.pack0.close();
    handles.pack1.close();
  }
}

describe("OpfsSahPoolBlobStore (synchronous OPFS SyncAccessHandle pack store)", () => {
  test("persists puts, overwrites, empty blobs, and deletes across reopen and recovers torn tails", () => {
    const active = new MemorySyncFile();
    const pack0 = new MemorySyncFile();
    const pack1 = new MemorySyncFile();

    const store1 = createOpfsSahPoolBlobPack("scope-1", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    store1.writeBlob("k-a", new Uint8Array([1, 2, 3, 4]));
    store1.writeBlob("k-empty", new Uint8Array(0));
    store1.writeBlob("k-b", new Uint8Array([9, 8]));
    store1.writeBlob("k-a", new Uint8Array([5, 6, 7]));
    store1.deleteBlob("k-b");
    expect(store1.readBlob("k-a")).toEqual(new Uint8Array([5, 6, 7]));
    expect(store1.readBlob("k-empty")).toEqual(new Uint8Array(0));
    expect(store1.readBlob("k-b")).toBeNull();
    store1.close();
    expect(store1.isClosed).toBe(true);
    expect(() => store1.readBlob("k-a")).toThrow(/closed/i);

    // Append simulated mid-write crash torn tail onto pack0.
    const validLen = pack0.data.byteLength;
    const torn = new Uint8Array(validLen + 19);
    torn.set(pack0.data);
    torn.set([0x54, 0x4c, 0x42, 0x32, 1, 0, 0, 0, 10, 0, 0, 0, 99], validLen);
    pack0.data = torn;

    // Reopen MUST truncate torn tail and preserve every committed record intact.
    const store2 = createOpfsSahPoolBlobPack("scope-1", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    expect(pack0.data.byteLength).toBe(validLen);
    expect(store2.readBlob("k-a")).toEqual(new Uint8Array([5, 6, 7]));
    expect(store2.readBlob("k-empty")).toEqual(new Uint8Array(0));
    expect(store2.readBlob("k-b")).toBeNull();

    // Quota failure rolls back partial write without corrupting existing blobs.
    pack0.failWritesAfterBytes = pack0.data.byteLength + 5;
    expect(() => store2.writeBlob("k-a", new Uint8Array(32))).toThrow(
      /QuotaExceededError/,
    );
    pack0.failWritesAfterBytes = null;
    expect(store2.readBlob("k-a")).toEqual(new Uint8Array([5, 6, 7]));

    // Short read fails closed instead of returning truncated ciphertext.
    pack0.shortReadNext = true;
    expect(() => store2.readBlob("k-a")).toThrow(/short read/i);
    store2.close();
  });

  test("dual-pack compaction reclaims dead bytes atomically and survives inactive-pack leftovers", () => {
    const active = new MemorySyncFile();
    const pack0 = new MemorySyncFile();
    const pack1 = new MemorySyncFile();

    const store = createOpfsSahPoolBlobPack(
      "scope-compact",
      {
        active: active.createHandle(),
        pack0: pack0.createHandle(),
        pack1: pack1.createHandle(),
      },
      { compactThresholdBytes: 64 },
    );
    for (let i = 0; i < 6; i += 1) {
      store.writeBlob("hot-key", new Uint8Array(40).fill(i + 1));
    }
    // Compaction flipped active slot to 1 and truncated old pack 0 to 0 bytes.
    expect(active.data[4]).toBe(1);
    expect(pack0.data.byteLength).toBe(0);
    expect(pack1.data.byteLength).toBeLessThan(120);
    expect(store.readBlob("hot-key")).toEqual(new Uint8Array(40).fill(6));
    store.close();

    // Simulate crashed compaction leftovers in inactive pack0 -> reopen cleans pack0 and keeps pack1.
    pack0.data = new Uint8Array([1, 2, 3, 4, 5]);
    const reopened = createOpfsSahPoolBlobPack("scope-compact", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    expect(pack0.data.byteLength).toBe(0);
    expect(reopened.readBlob("hot-key")).toEqual(new Uint8Array(40).fill(6));
    reopened.clear();
    expect(reopened.readBlob("hot-key")).toBeNull();
    expect(pack0.data.byteLength).toBe(0);
    expect(pack1.data.byteLength).toBe(0);
    reopened.close();
  });

  test("best-effort compaction failure under quota pressure still preserves committed writeBlob", () => {
    const active = new MemorySyncFile();
    const pack0 = new MemorySyncFile();
    const pack1 = new MemorySyncFile();
    pack1.failWritesAfterBytes = 10;

    const store = createOpfsSahPoolBlobPack(
      "scope-quota-compact",
      {
        active: active.createHandle(),
        pack0: pack0.createHandle(),
        pack1: pack1.createHandle(),
      },
      { compactThresholdBytes: 32 },
    );
    store.writeBlob("k", new Uint8Array(40).fill(1));
    // Second write triggers maybeCompact() which fails on pack1 quota, but writeBlob MUST succeed.
    store.writeBlob("k", new Uint8Array(40).fill(2));
    expect(store.readBlob("k")).toEqual(new Uint8Array(40).fill(2));
    expect(active.data.byteLength === 0 || active.data[4] === 0).toBe(true);
    expect(pack1.data.byteLength).toBe(0);
    store.close();
  });

  test("SHA-256 scope isolation prevents collisions, retries contention, and deletes only target scope", async () => {
    const dirA = await deriveOpfsBlobScopeDirName("a/b");
    const dirB = await deriveOpfsBlobScopeDirName("a_b");
    expect(dirA).not.toBe(dirB);
    expect(dirA).toMatch(/^scope-[0-9a-f]{40}$/);

    const root = new FakeOpfsDir();
    const getRootDirectory = async () => root;
    const storeA = await openOpfsSahPoolBlobStore("a/b", { getRootDirectory });
    const storeB = await openOpfsSahPoolBlobStore("a_b", { getRootDirectory });
    storeA.writeBlob("blob-1", new Uint8Array([11, 22]));
    storeB.writeBlob("blob-1", new Uint8Array([33, 44]));
    storeA.close();
    storeB.close();

    // Transient NoModificationAllowedError contention retries and succeeds cleanly.
    const blobsRoot = root.dirs.get(OPFS_BLOB_STORE_ROOT_DIR);
    const pack0A = blobsRoot?.dirs.get(dirA)?.files.get("blobs-0.pack");
    if (pack0A) {
      pack0A.transientLockErrorsRemaining = 2;
    }
    const reopenedA = await openOpfsSahPoolBlobStore("a/b", {
      getRootDirectory,
      retryBaseMs: 1,
    });
    expect(reopenedA.readBlob("blob-1")).toEqual(new Uint8Array([11, 22]));
    reopenedA.close();

    // Deleting scope "a/b" leaves scope "a_b" completely untouched.
    await deleteOpfsSahPoolBlobStore("a/b", { getRootDirectory });
    const reopenedB = await openOpfsSahPoolBlobStore("a_b", {
      getRootDirectory,
    });
    expect(reopenedB.readBlob("blob-1")).toEqual(new Uint8Array([33, 44]));
    reopenedB.close();

    // Deleting an already-deleted scope is idempotent.
    await deleteOpfsSahPoolBlobStore("a/b", { getRootDirectory });
  });

  test("CRC-32 catches version, header, and body corruption while recovering zero and truncated tails", () => {
    const active = new MemorySyncFile();
    const pack0 = new MemorySyncFile();
    const pack1 = new MemorySyncFile();

    const store = createOpfsSahPoolBlobPack("scope-crc", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    store.writeBlob("k-1", new Uint8Array([10, 20, 30, 40]));
    store.writeBlob("k-2", new Uint8Array([50, 60, 70, 80]));
    store.close();

    const cleanSnapshot = pack0.data.slice();

    // 1) OS zero-filled tail at EOF is truncated cleanly.
    const zeroTail = new Uint8Array(cleanSnapshot.byteLength + 32);
    zeroTail.set(cleanSnapshot);
    pack0.data = zeroTail;
    const recoveredZero = createOpfsSahPoolBlobPack("scope-crc", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    expect(pack0.data.byteLength).toBe(cleanSnapshot.byteLength);
    expect(recoveredZero.readBlob("k-2")).toEqual(
      new Uint8Array([50, 60, 70, 80]),
    );
    recoveredZero.close();

    // 2) Authentic v2 record truncated mid-body at EOF is treated as torn tail and truncated cleanly.
    const extraActive = new MemorySyncFile();
    const extraPack0 = new MemorySyncFile();
    const extraPack1 = new MemorySyncFile();
    const extraStore = createOpfsSahPoolBlobPack("scope-torn-body", {
      active: extraActive.createHandle(),
      pack0: extraPack0.createHandle(),
      pack1: extraPack1.createHandle(),
    });
    extraStore.writeBlob("k-torn", new Uint8Array(64).fill(9));
    extraStore.close();
    const tornBodyFrame = extraPack0.data.subarray(0, 40);
    const truncated = new Uint8Array(
      cleanSnapshot.byteLength + tornBodyFrame.byteLength,
    );
    truncated.set(cleanSnapshot);
    truncated.set(tornBodyFrame, cleanSnapshot.byteLength);
    pack0.data = truncated;
    const recoveredTrunc = createOpfsSahPoolBlobPack("scope-crc", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    expect(pack0.data.byteLength).toBe(cleanSnapshot.byteLength);
    recoveredTrunc.close();

    // 2b) Mid-file bit-flip in valLen inflating recordSize past EOF fails closed (NEVER truncates k-2).
    const inflatedValLen = cleanSnapshot.slice();
    inflatedValLen[11] = (inflatedValLen[11] ?? 0) ^ 0x40;
    pack0.data = inflatedValLen;
    expectPackOpenFailure(
      active,
      pack0,
      pack1,
      /header CRC-32 checksum mismatch/i,
    );
    expect(pack0.data.byteLength).toBe(inflatedValLen.byteLength);

    // 3) Legacy v1 TLBP header fails closed with explicit format-version error.
    const legacyV1 = cleanSnapshot.slice();
    legacyV1[3] = 0x50; // "TLBP"
    pack0.data = legacyV1;
    expectPackOpenFailure(
      active,
      pack0,
      pack1,
      /unsupported OPFS blob pack format version/i,
    );

    // 4) Mid-file header/key bit-flip fails closed on open (header CRC-32) without truncating.
    const corruptedHeader = cleanSnapshot.slice();
    corruptedHeader[21] = (corruptedHeader[21] ?? 0) ^ 0xff; // flip key byte in record #1
    pack0.data = corruptedHeader;
    expectPackOpenFailure(
      active,
      pack0,
      pack1,
      /header CRC-32 checksum mismatch/i,
    );
    expect(pack0.data.byteLength).toBe(corruptedHeader.byteLength);

    // 5) Body bit-flip passes O(metadata) open, then fails closed on readBlob and compact().
    const corruptedBody = cleanSnapshot.slice();
    const bodyIdx = corruptedBody.byteLength - 6;
    corruptedBody[bodyIdx] = (corruptedBody[bodyIdx] ?? 0) ^ 0xff;
    pack0.data = corruptedBody;
    const bodyStore = createOpfsSahPoolBlobPack("scope-crc", {
      active: active.createHandle(),
      pack0: pack0.createHandle(),
      pack1: pack1.createHandle(),
    });
    expect(() => bodyStore.readBlob("k-2")).toThrow(
      /body CRC-32 checksum mismatch/i,
    );
    expect(() => bodyStore.compact()).toThrow(/body CRC-32 checksum mismatch/i);
    bodyStore.close();

    // 6) Short read during scan fails closed instead of silently truncating valid records.
    pack0.data = cleanSnapshot.slice();
    pack0.shortReadNext = true;
    expectPackOpenFailure(active, pack0, pack1, /short read/i);
    expect(pack0.data.byteLength).toBe(cleanSnapshot.byteLength);
  });

  test("rejects a hung createSyncAccessHandle with SahPoolStepTimeoutError without retrying and releases handles", async () => {
    const root = new FakeOpfsDir();
    const getRootDirectory = async () => root;
    const initial = await openOpfsSahPoolBlobStore("scope-hang", {
      getRootDirectory,
    });
    initial.close();

    const dirName = await deriveOpfsBlobScopeDirName("scope-hang");
    const scopeFiles = root.dirs
      .get(OPFS_BLOB_STORE_ROOT_DIR)
      ?.dirs.get(dirName)?.files;
    const active = scopeFiles?.get("blobs.active");
    const pack0 = scopeFiles?.get("blobs-0.pack");
    const pack1 = scopeFiles?.get("blobs-1.pack");
    if (!active || !pack0 || !pack1) {
      throw new Error("Expected blob store pack files to exist");
    }

    // Never-settling createSyncAccessHandle on pack1 rejects fast without retrying and closes active/pack0.
    pack1.createHandleAttempts = 0;
    pack1.hangCreatePromise = new Promise<SyncAccessHandleLike>(() => {});
    let caught: unknown;
    try {
      await openOpfsSahPoolBlobStore("scope-hang", {
        getRootDirectory,
        maxAcquireAttempts: 5,
        retryBaseMs: 1,
        stepHangTimeoutMs: 25,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SahPoolStepTimeoutError);
    expect(pack1.createHandleAttempts).toBe(1);
    expect(active.locked).toBe(false);
    expect(pack0.locked).toBe(false);

    // A timed-out handle that resolves late is closed immediately rather than leaking its OPFS lock.
    let resolveLate!: (handle: SyncAccessHandleLike) => void;
    pack1.createHandleAttempts = 0;
    pack1.hangCreatePromise = new Promise<SyncAccessHandleLike>((resolve) => {
      resolveLate = resolve;
    });
    await expect(
      openOpfsSahPoolBlobStore("scope-hang", {
        getRootDirectory,
        maxAcquireAttempts: 3,
        retryBaseMs: 1,
        stepHangTimeoutMs: 25,
      }),
    ).rejects.toBeInstanceOf(SahPoolStepTimeoutError);
    expect(pack1.createHandleAttempts).toBe(1);
    expect(active.locked).toBe(false);
    expect(pack0.locked).toBe(false);

    resolveLate(pack1.createHandle());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pack1.locked).toBe(false);

    pack1.hangCreatePromise = null;
    const reopened = await openOpfsSahPoolBlobStore("scope-hang", {
      getRootDirectory,
    });
    reopened.close();
  });
});
