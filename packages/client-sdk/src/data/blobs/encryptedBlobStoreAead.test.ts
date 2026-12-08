import { expect, spyOn, test } from "bun:test";
import {
  type BlobByteSource,
  type BlobBytes,
  BlobIntegrityError,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "./blobContracts";
import { ENCRYPTED_BLOB_CHUNK_SIZE } from "./encryptedBlobEnvelope";
import {
  createLazyEncryptedBlobStore,
  wrapEncryptedBlobStore,
} from "./encryptedBlobStore";
import { transitionLazyEncryptedBlobStoreState } from "./encryptedBlobStoreState";

const TEXT_ENCODER = new TextEncoder();

function copyBytes(bytes: Uint8Array): BlobBytes {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function createInspectableBlobStore(): {
  rawBytesByKey: Map<string, BlobBytes>;
  store: BlobStore;
} {
  const rawBytesByKey = new Map<string, BlobBytes>();

  return {
    rawBytesByKey,
    store: {
      async deleteBytes(storageKey) {
        rawBytesByKey.delete(storageKey);
      },
      async openByteSource(storageKey) {
        const bytes = rawBytesByKey.get(storageKey);
        return bytes ? createBlobByteSource(copyBytes(bytes)) : null;
      },
      async readBytes(storageKey) {
        const source = await this.openByteSource(storageKey);
        return source ? readBlobByteSource(source) : null;
      },
      async writeByteSource(storageKey, source) {
        rawBytesByKey.set(storageKey, await readBlobByteSource(source));
      },
      async writeBytes(storageKey, bytes) {
        await this.writeByteSource(storageKey, createBlobByteSource(bytes));
      },
    },
  };
}

test("encrypted blob store validates custom AEAD key requirements", async () => {
  const { store: innerStore } = createInspectableBlobStore();
  const noopAead = {
    open: () => new Uint8Array(),
    seal: () => new Uint8Array(16),
  };

  expect(() =>
    wrapEncryptedBlobStore(innerStore, {
      aead: noopAead,
      key: "passphrase",
      namespace: "identity-a",
    }),
  ).toThrow("custom AEAD backend requires a raw 32-byte Uint8Array key");

  const cryptoKey = await crypto.subtle.generateKey(
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  expect(() =>
    wrapEncryptedBlobStore(innerStore, {
      aead: noopAead,
      key: cryptoKey,
      namespace: "identity-a",
    }),
  ).toThrow("custom AEAD backend requires a raw 32-byte Uint8Array key");

  expect(() =>
    wrapEncryptedBlobStore(innerStore, {
      aead: noopAead,
      key: new Uint8Array(16),
      namespace: "identity-a",
    }),
  ).toThrow("AES-256-GCM key must be 32 bytes");
});

test("encrypted blob store delegates to custom AEAD without WebCrypto encrypt/decrypt", async () => {
  const { rawBytesByKey, store: innerStore } = createInspectableBlobStore();
  const rawKey = new Uint8Array(32).fill(0x5a);
  const sealCalls: Array<{
    aadLength: number;
    ivLength: number;
    keyFirstByte: number;
    plaintextLength: number;
  }> = [];
  const openCalls: Array<{
    aadLength: number;
    ciphertextLength: number;
    ivLength: number;
    keyFirstByte: number;
  }> = [];
  let capturedKeyRef: Uint8Array | undefined;
  const TAG_BYTES = 16;

  // Toy authenticated reversible transform for unit testing delegation without WebCrypto.
  const customAead = {
    open(input: {
      readonly aad: Uint8Array;
      readonly ciphertext: Uint8Array;
      readonly iv: Uint8Array;
      readonly key: Uint8Array;
    }): Uint8Array {
      capturedKeyRef = input.key;
      openCalls.push({
        aadLength: input.aad.byteLength,
        ciphertextLength: input.ciphertext.byteLength,
        ivLength: input.iv.byteLength,
        keyFirstByte: input.key[0] ?? 0,
      });
      const bodyLen = input.ciphertext.byteLength - TAG_BYTES;
      if (bodyLen < 0) {
        throw new Error("truncated");
      }
      const out = new Uint8Array(bodyLen);
      let tagByte = input.key[0] ?? 0;
      for (let i = 0; i < bodyLen; i += 1) {
        const plain = (input.ciphertext[i] ?? 0) ^ (input.key[i % 32] ?? 0);
        out[i] = plain;
        tagByte = (tagByte + plain) & 0xff;
      }
      for (let i = 0; i < TAG_BYTES; i += 1) {
        if (input.ciphertext[bodyLen + i] !== tagByte) {
          throw new Error("bad tag");
        }
      }
      return out;
    },
    seal(input: {
      readonly aad: Uint8Array;
      readonly iv: Uint8Array;
      readonly key: Uint8Array;
      readonly plaintext: Uint8Array;
    }): Uint8Array {
      sealCalls.push({
        aadLength: input.aad.byteLength,
        ivLength: input.iv.byteLength,
        keyFirstByte: input.key[0] ?? 0,
        plaintextLength: input.plaintext.byteLength,
      });
      const out = new Uint8Array(input.plaintext.byteLength + TAG_BYTES);
      let tagByte = input.key[0] ?? 0;
      for (let i = 0; i < input.plaintext.byteLength; i += 1) {
        const plain = input.plaintext[i] ?? 0;
        out[i] = plain ^ (input.key[i % 32] ?? 0);
        tagByte = (tagByte + plain) & 0xff;
      }
      out.fill(tagByte, input.plaintext.byteLength);
      return out;
    },
  };

  const store = wrapEncryptedBlobStore(innerStore, {
    aead: customAead,
    key: rawKey,
    namespace: "identity-a",
  });
  // Caller wiping its copy of the raw key must not affect the wrapped store.
  rawKey.fill(0);

  const encryptSpy = spyOn(crypto.subtle, "encrypt");
  const decryptSpy = spyOn(crypto.subtle, "decrypt");
  try {
    const payload = TEXT_ENCODER.encode("custom aead payload");
    await store.writeBytes("attachment-aead", payload);
    await expect(store.readBytes("attachment-aead")).resolves.toEqual(payload);
    expect(encryptSpy).not.toHaveBeenCalled();
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(sealCalls).toEqual([
      {
        aadLength: expect.any(Number),
        ivLength: 12,
        keyFirstByte: 0x5a,
        plaintextLength: payload.byteLength,
      },
    ]);
    expect(openCalls).toEqual([
      {
        aadLength: expect.any(Number),
        ciphertextLength: payload.byteLength + TAG_BYTES,
        ivLength: 12,
        keyFirstByte: 0x5a,
      },
    ]);

    const stored = rawBytesByKey.get("attachment-aead");
    if (!stored) {
      throw new Error("Expected encrypted bytes.");
    }
    const tampered = copyBytes(stored);
    tampered[tampered.byteLength - 1] =
      (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
    rawBytesByKey.set("attachment-aead", tampered);
    await expect(store.readBytes("attachment-aead")).rejects.toBeInstanceOf(
      BlobIntegrityError,
    );

    // Closing the store zeroes the copied raw key bytes and rejects further I/O.
    store.close?.();
    expect(capturedKeyRef).toBeDefined();
    expect(capturedKeyRef?.every((byte) => byte === 0)).toBe(true);
    await expect(store.readBytes("attachment-aead")).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
    await expect(store.writeBytes("attachment-2", payload)).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
  } finally {
    encryptSpy.mockRestore();
    decryptSpy.mockRestore();
  }
});

test("closing during a multi-chunk write or open read aborts without sealing under a zeroed key", async () => {
  const { store: innerStore } = createInspectableBlobStore();
  const rawKey = new Uint8Array(32).fill(0x7c);
  const observedSealKeys: number[] = [];
  const TAG_BYTES = 16;

  const customAead = {
    open(input: {
      readonly aad: Uint8Array;
      readonly ciphertext: Uint8Array;
      readonly iv: Uint8Array;
      readonly key: Uint8Array;
    }): Uint8Array {
      const bodyLen = input.ciphertext.byteLength - TAG_BYTES;
      const out = new Uint8Array(bodyLen);
      for (let i = 0; i < bodyLen; i += 1) {
        out[i] = (input.ciphertext[i] ?? 0) ^ (input.key[i % 32] ?? 0);
      }
      return out;
    },
    seal(input: {
      readonly aad: Uint8Array;
      readonly iv: Uint8Array;
      readonly key: Uint8Array;
      readonly plaintext: Uint8Array;
    }): Uint8Array {
      observedSealKeys.push(input.key[0] ?? 0);
      const out = new Uint8Array(input.plaintext.byteLength + TAG_BYTES);
      for (let i = 0; i < input.plaintext.byteLength; i += 1) {
        out[i] = (input.plaintext[i] ?? 0) ^ (input.key[i % 32] ?? 0);
      }
      return out;
    },
  };

  // Multi-chunk write closed between chunk 0 and chunk 1 must abort without calling seal with zero key.
  const writerStore = wrapEncryptedBlobStore(innerStore, {
    aead: customAead,
    key: rawKey,
    namespace: "identity-a",
  });
  let chunkReads = 0;
  const multiChunkSource: BlobByteSource = {
    byteLength: ENCRYPTED_BLOB_CHUNK_SIZE + 64,
    async read(_offset, byteLength) {
      chunkReads += 1;
      if (chunkReads === 2) {
        writerStore.close?.();
      }
      return new Uint8Array(byteLength).fill(0x41);
    },
  };
  await expect(
    writerStore.writeByteSource("multi-chunk", multiChunkSource),
  ).rejects.toThrow("Encrypted blob store is closed.");
  // Only chunk 0 was sealed (with non-zero key 0x7c); chunk 1 never sealed with 0x00.
  expect(observedSealKeys).toEqual([0x7c]);

  // Open decrypted byte source whose store closes before reading fails with "closed", not BlobIntegrityError.
  const readerStore = wrapEncryptedBlobStore(innerStore, {
    aead: customAead,
    key: rawKey,
    namespace: "identity-a",
  });
  await readerStore.writeBytes("ready-blob", TEXT_ENCODER.encode("hello"));
  const openSource = await readerStore.openByteSource("ready-blob");
  if (!openSource) {
    throw new Error("Expected decrypted byte source.");
  }
  readerStore.close?.();
  await expect(openSource.read(0, 5)).rejects.toThrow(
    "Encrypted blob store is closed.",
  );
});

test("non-integrity AEAD errors propagate unchanged instead of turning into BlobIntegrityError", async () => {
  const { store: innerStore } = createInspectableBlobStore();
  const rawKey = new Uint8Array(32).fill(0x22);
  let openMode: "crypto" | "unavailable" = "unavailable";

  class FakeNativeError extends Error {
    constructor(
      readonly kind: string,
      message: string,
    ) {
      super(message);
    }
  }

  const store = wrapEncryptedBlobStore(innerStore, {
    aead: {
      open() {
        throw new FakeNativeError(openMode, `backend ${openMode}`);
      },
      seal(input) {
        return new Uint8Array(input.plaintext.byteLength + 16);
      },
    },
    key: rawKey,
    namespace: "identity-a",
  });

  await store.writeBytes("blob-1", TEXT_ENCODER.encode("payload"));
  await expect(store.readBytes("blob-1")).rejects.toThrow(
    "backend unavailable",
  );

  openMode = "crypto";
  await expect(store.readBytes("blob-1")).rejects.toBeInstanceOf(
    BlobIntegrityError,
  );
});

test("lazy encrypted blob store forwards close() across idle, initializing, and ready transitions", async () => {
  const opfsFiles = new Map<string, BlobBytes>();
  const makeFakeDirectory = () => ({
    async getDirectoryHandle() {
      return makeFakeDirectory();
    },
    async getFileHandle(name: string, options?: FileSystemGetFileOptions) {
      if (!opfsFiles.has(name) && !options?.create) {
        throw new DOMException("File not found", "NotFoundError");
      }
      return {
        async createWritable() {
          let pending = new Uint8Array();
          return {
            async abort() {
              pending = new Uint8Array();
            },
            async close() {
              opfsFiles.set(name, copyBytes(pending));
            },
            async write(chunk: Uint8Array) {
              const next = new Uint8Array(
                pending.byteLength + chunk.byteLength,
              );
              next.set(pending);
              next.set(chunk, pending.byteLength);
              pending = next;
            },
          };
        },
        async getFile() {
          const bytes = opfsFiles.get(name);
          if (!bytes) {
            throw new DOMException("File not found", "NotFoundError");
          }
          return new Blob([bytes]);
        },
      };
    },
    async removeEntry(name: string) {
      opfsFiles.delete(name);
    },
  });
  const previousNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      storage: {
        getDirectory: async () => makeFakeDirectory(),
      },
    },
  });

  try {
    // 1. Closing from `idle` never invokes keyProvider and rejects reads.
    let idleCalls = 0;
    const idleStore = createLazyEncryptedBlobStore("identity-a", async () => {
      idleCalls += 1;
      return "test-key";
    });
    idleStore.close?.();
    await expect(idleStore.readBytes("item")).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
    expect(idleCalls).toBe(0);

    // 2. Closing while `initializing` rejects the pending read once keyProvider
    // resolves and leaves the lazy store closed.
    let resolveDeferredKey: ((key: string) => void) | undefined;
    let initCalls = 0;
    const initStore = createLazyEncryptedBlobStore("identity-a", () => {
      initCalls += 1;
      return new Promise<string>((resolve) => {
        resolveDeferredKey = resolve;
      });
    });
    const pendingRead = initStore.readBytes("item");
    initStore.close?.();
    resolveDeferredKey?.("deferred-key");
    await expect(pendingRead).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
    await expect(initStore.readBytes("item")).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
    expect(initCalls).toBe(1);

    // 3. Closing from `ready` closes the inner encrypted store and stops open reads.
    const readyStore = createLazyEncryptedBlobStore(
      "identity-a",
      async () => "ready-key",
    );
    await readyStore.writeBytes("ready-item", TEXT_ENCODER.encode("value"));
    const openSource = await readyStore.openByteSource("ready-item");
    if (!openSource) {
      throw new Error("Expected open byte source from lazy store.");
    }
    readyStore.close?.();
    await expect(openSource.read(0, 5)).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
    await expect(readyStore.readBytes("ready-item")).rejects.toThrow(
      "Encrypted blob store is closed.",
    );
  } finally {
    if (previousNavigator) {
      Object.defineProperty(globalThis, "navigator", previousNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }

  // Also verify the pure state transition returns `storeToClose` on late resolve
  // so the caller unconditionally closes any store created after `close()`.
  const createdStore = createInspectableBlobStore().store;
  const started = transitionLazyEncryptedBlobStoreState(
    { status: "idle" },
    { initId: 1, promise: Promise.resolve(createdStore), type: "start" },
  );
  const closedMidInit = transitionLazyEncryptedBlobStoreState(
    started.nextState,
    { type: "close" },
  );
  const lateResolve = transitionLazyEncryptedBlobStoreState(
    closedMidInit.nextState,
    { initId: 1, store: createdStore, type: "resolve" },
  );
  expect(lateResolve.nextState.status).toBe("closed");
  expect(lateResolve.storeToClose).toBe(createdStore);
});
