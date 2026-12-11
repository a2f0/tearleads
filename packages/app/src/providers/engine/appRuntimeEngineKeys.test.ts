import { expect, test } from "bun:test";
import type { LocalKeyring } from "@tearleads/client-sdk";
import { MISSING_LOCAL_KEYRING_SQLITE_ERROR } from "../db/sqliteCipherKey";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import { createAppRuntimeEngineKeyResolver } from "./appRuntimeEngineKeys";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("persistent opens without a keyring fail hard; memory opens mint ephemeral keys", async () => {
  const resolver = createAppRuntimeEngineKeyResolver(undefined);

  await expect(
    resolver.resolve({ persistence: "opfs-sahpool", scopeKey: "fp-a" }),
  ).rejects.toThrow(MISSING_LOCAL_KEYRING_SQLITE_ERROR);

  const first = await resolver.resolve({
    persistence: "memory",
    scopeKey: "fp-a",
  });
  const second = await resolver.resolve({
    persistence: "memory",
    scopeKey: "fp-a",
  });
  expect(first.blobKey.byteLength).toBe(32);
  expect(first.key).toMatch(/^[0-9a-f]{64}$/u);
  expect(second.key).not.toBe(first.key);
});

test("reuses one cached keyring across resolves and closes it on dispose", async () => {
  let created = 0;
  let closed = 0;
  const factory: LocalKeyringFactory = () => {
    created += 1;
    return {
      close() {
        closed += 1;
      },
      async deleteSession() {},
      async getOrCreateSession() {
        return {
          deriveKey: async () => new Uint8Array(32).fill(0x2a),
          dispose() {},
          sqliteKey: "sqlite-key-value",
        } as unknown as Awaited<ReturnType<LocalKeyring["getOrCreateSession"]>>;
      },
      async loadSession() {
        return null;
      },
    };
  };

  const resolver = createAppRuntimeEngineKeyResolver(factory);
  const first = await resolver.resolve({
    persistence: "opfs-sahpool",
    scopeKey: "fp-a",
  });
  const second = await resolver.resolve({
    persistence: "opfs-sahpool",
    scopeKey: "fp-b",
  });
  expect(first.key).toBe("sqlite-key-value");
  expect(second.key).toBe("sqlite-key-value");
  expect(created).toBe(1);
  expect(closed).toBe(0);

  resolver.dispose();
  expect(closed).toBe(1);
});

test("timeout retires cached keyring, zeroes late-resolving blobKey, and allows fresh retry", async () => {
  const hungBlobKey = createDeferred<Uint8Array>();
  const lateSecretBytes = new Uint8Array(32).fill(0xab);
  let created = 0;
  let closed = 0;
  let invalidated = 0;

  const factory: LocalKeyringFactory = Object.assign(
    (): LocalKeyring => {
      created += 1;
      const instanceNumber = created;
      return {
        close() {
          closed += 1;
        },
        async deleteSession() {},
        async getOrCreateSession() {
          return {
            deriveKey: async () =>
              instanceNumber === 1
                ? hungBlobKey.promise
                : new Uint8Array(32).fill(0xcd),
            dispose() {},
            sqliteKey: `sqlite-key-${instanceNumber}`,
          } as unknown as Awaited<
            ReturnType<LocalKeyring["getOrCreateSession"]>
          >;
        },
        async loadSession() {
          return null;
        },
      };
    },
    {
      invalidateCachedKeyring() {
        invalidated += 1;
      },
    },
  );

  const resolver = createAppRuntimeEngineKeyResolver(factory, 15);

  await expect(
    resolver.resolve({ persistence: "opfs-sahpool", scopeKey: "fp-timeout" }),
  ).rejects.toThrow("Rust engine key derivation timed out after 15ms.");
  expect(closed).toBe(1);
  expect(invalidated).toBe(1);

  // Late-resolving promise must zero its blob key bytes in place.
  hungBlobKey.resolve(lateSecretBytes);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(Array.from(lateSecretBytes)).toEqual(new Array(32).fill(0));

  // A subsequent resolve allocates a clean replacement keyring and succeeds.
  const recovered = await resolver.resolve({
    persistence: "opfs-sahpool",
    scopeKey: "fp-timeout",
  });
  expect(created).toBe(2);
  expect(recovered.key).toBe("sqlite-key-2");
  expect(recovered.blobKey[0]).toBe(0xcd);
  resolver.dispose();
  expect(closed).toBe(2);
});
