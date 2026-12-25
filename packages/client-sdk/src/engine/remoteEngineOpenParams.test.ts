import { expect, test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import { remoteEngineOpenParams } from "./remoteEngineOpenParams";

const STORED = {
  dbName: "vault",
  key: "vault-secret",
  persistence: "opfs-sahpool",
  scopeKey: "scope-a",
} as const;

test("a stored engine opens with one 32-byte blob key for each scope", async () => {
  const first = await remoteEngineOpenParams(STORED);
  expect(first).toEqual({
    blobKeyBase64: expect.any(String),
    blobNamespace: "scope-a",
    cipher: "chacha20",
    dbName: "vault",
    key: "vault-secret",
    persistence: "opfs-sahpool",
  });
  expect(base64ToBytes(first.blobKeyBase64 ?? "")).toHaveLength(32);
  expect(await remoteEngineOpenParams(STORED)).toEqual(first);
  const other = await remoteEngineOpenParams({ ...STORED, scopeKey: "b" });
  expect(other.blobKeyBase64).not.toBe(first.blobKeyBase64);
});

test("a given blob key is sent and stays the caller's", async () => {
  const blobKey = new Uint8Array(32).fill(7);
  const params = await remoteEngineOpenParams({
    ...STORED,
    blobKey,
    blobNamespace: "files",
    runtimePeerSeed: "seed",
  });
  expect(params).toMatchObject({
    blobNamespace: "files",
    runtimePeerSeed: "seed",
  });
  expect(base64ToBytes(params.blobKeyBase64 ?? "")).toEqual(blobKey);
  expect(blobKey).toEqual(new Uint8Array(32).fill(7));
});

test("an engine in memory opens without a blob key", async () => {
  const params = await remoteEngineOpenParams({
    ...STORED,
    persistence: "memory",
  });
  expect("blobKeyBase64" in params).toBe(false);
});
