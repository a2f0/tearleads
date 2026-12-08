import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapEncryptedBlobStore } from "@tearleads/client-sdk";
import { createFileBlobStore } from "./fileBlobStore";
import { type OpenStore, openStore } from "./openStore";
import { deriveStorageKey } from "./storageKeys";
import { acquireStoreLock } from "./storageLock";
import { storeLocation } from "./storagePaths";

const IDENTITY = {
  signingFingerprint: "a".repeat(64),
  signingPrivateKey: new Uint8Array(64).fill(1),
};
const OTHER_IDENTITY = {
  signingFingerprint: "b".repeat(64),
  signingPrivateKey: new Uint8Array(64).fill(2),
};
const text = (value: string) => new TextEncoder().encode(value);
const mode = (path: string) => statSync(path).mode & 0o777;

const created: string[] = [];
const opened: OpenStore[] = [];

function dataDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-open-store-"));
  created.push(directory);
  return directory;
}

async function open(...args: Parameters<typeof openStore>): Promise<OpenStore> {
  const store = await openStore(...args);
  opened.push(store);
  return store;
}

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a store is created private, and holds rows and blobs between opens", async () => {
  const dataDir = dataDirectory();
  const request = { dataDir, target: "staging" } as const;
  const directory = join(dataDir, "staging", IDENTITY.signingFingerprint);

  const first = await open(request, IDENTITY);
  await first.client.exec({ sql: "CREATE TABLE notes (body TEXT NOT NULL)" });
  await first.client.exec({ sql: "INSERT INTO notes VALUES ('kept')" });
  await first.blobStore.writeBytes("blob-1", text("attachment"));
  expect(readdirSync(directory).sort()).toEqual(["blobs", "lock", "state.db"]);
  first.close();

  for (const path of [
    join(dataDir, "staging"),
    directory,
    join(directory, "blobs"),
  ]) {
    expect(mode(path)).toBe(0o700);
  }
  expect(mode(join(directory, "state.db"))).toBe(0o600);
  expect(readdirSync(directory).sort()).toEqual(["blobs", "state.db"]);

  const second = await open(request, IDENTITY);
  expect(
    (
      await second.client.exec({
        rowMode: "object",
        sql: "SELECT * FROM notes",
      })
    ).rows,
  ).toEqual([{ body: "kept" }]);
  expect(
    new TextDecoder().decode(
      (await second.blobStore.readBytes("blob-1")) ?? undefined,
    ),
  ).toBe("attachment");
});

test("each identity and target has a store the others cannot open", async () => {
  const dataDir = dataDirectory();
  const mine = await open({ dataDir, target: "staging" }, IDENTITY);
  await mine.blobStore.writeBytes("blob-1", text("mine"));
  const theirs = await open({ dataDir, target: "staging" }, OTHER_IDENTITY);
  const production = await open({ dataDir, target: "production" }, IDENTITY);

  expect(await theirs.blobStore.readBytes("blob-1")).toBeNull();
  expect(await production.blobStore.readBytes("blob-1")).toBeNull();
  expect(readdirSync(join(dataDir, "staging")).sort()).toEqual([
    IDENTITY.signingFingerprint,
    OTHER_IDENTITY.signingFingerprint,
  ]);
  mine.close();

  // Another identity's keys do not open this identity's store.
  const refused = openStore(
    { dataDir, target: "staging" },
    { ...OTHER_IDENTITY, signingFingerprint: IDENTITY.signingFingerprint },
  );
  await expect(refused).rejects.toThrow(
    "cannot be read with this recovery key",
  );
});

test("the history key is the same bytes in a fresh copy each time", async () => {
  const dataDir = dataDirectory();
  const store = await open({ dataDir, target: "staging" }, IDENTITY);
  const scope = {
    identityTrustDomain: "https://api.example",
    signingFingerprint: IDENTITY.signingFingerprint,
  };

  const first = await store.principalHistoryKeyProvider(scope);
  const hex = Buffer.from(first).toString("hex");
  // The SDK wipes each key after using it.
  first.fill(0);
  const second = await store.principalHistoryKeyProvider(scope);

  expect(second).toHaveLength(32);
  expect(Buffer.from(second).toString("hex")).toBe(hex);
  // Only for the identity the store belongs to.
  await expect(
    store.principalHistoryKeyProvider({
      ...scope,
      signingFingerprint: OTHER_IDENTITY.signingFingerprint,
    }),
  ).rejects.toThrow(
    "A history key was asked for an identity this store does not belong to.",
  );
});

test("existing directories are closed to others, and links are refused", async () => {
  const dataDir = dataDirectory();
  chmodSync(dataDir, 0o755);
  mkdirSync(join(dataDir, "staging"), { mode: 0o755 });
  chmodSync(join(dataDir, "staging"), 0o755);

  (await open({ dataDir, target: "staging" }, IDENTITY)).close();
  expect(mode(join(dataDir, "staging"))).toBe(0o700);
  // The data directory is the user's own to arrange.
  expect(mode(dataDir)).toBe(0o755);

  const elsewhere = dataDirectory();
  symlinkSync(elsewhere, join(dataDir, "production"));
  await expect(
    openStore({ dataDir, target: "production" }, IDENTITY),
  ).rejects.toThrow(
    `${join(dataDir, "production")} is not a real directory; local data must be in one.`,
  );
  symlinkSync(
    elsewhere,
    join(dataDir, "staging", OTHER_IDENTITY.signingFingerprint),
  );
  await expect(
    openStore({ dataDir, target: "staging" }, OTHER_IDENTITY),
  ).rejects.toThrow("is not a real directory; local data must be in one.");
  expect(readdirSync(elsewhere)).toEqual([]);
});

test("a busy store is waited on, then refused with a way out", async () => {
  const dataDir = dataDirectory();
  const request = { dataDir, target: "staging" } as const;
  (await open(request, IDENTITY)).close();
  const lockFile = join(
    dataDir,
    "staging",
    IDENTITY.signingFingerprint,
    "lock",
  );
  const lock = await acquireStoreLock(lockFile);
  const waits: (number | null)[] = [];

  try {
    await expect(
      openStore(
        { ...request, onWait: (pid) => waits.push(pid), waitMs: 150 },
        IDENTITY,
      ),
    ).rejects.toThrow(
      /is using this account's local data\. Wait for it to finish, then try again\. Or pass --ephemeral to run this command without local data\.$/u,
    );
    expect(waits).toEqual([process.pid]);
  } finally {
    lock.release();
  }
});

test("a store that cannot be opened is left as found and frees its lock", async () => {
  const dataDir = dataDirectory();
  const request = { dataDir, target: "staging" } as const;
  const directory = join(dataDir, "staging", IDENTITY.signingFingerprint);
  const store = await open(request, IDENTITY);
  await store.client.exec({
    sql: "INSERT INTO local_schema_migrations (version, name, applied_at) SELECT max(version) + 1, 'from a newer build', 0 FROM local_schema_migrations",
  });
  store.close();

  await expect(openStore(request, IDENTITY)).rejects.toThrow(
    /^This account's local data does not match this version of tearleads \(Local database schema version \d+ is newer than this app supports .+\)\. Update tearleads, or run `tearleads storage clear --env staging` to remove the local data \(the next command pulls everything again\), or pass --ephemeral to run this command without local data\.$/u,
  );
  expect(existsSync(join(directory, "lock"))).toBe(false);

  writeFileSync(join(directory, "state.db"), Buffer.alloc(8192, "damaged "));
  await expect(openStore(request, IDENTITY)).rejects.toThrow(
    "To continue, run `tearleads storage clear --env staging` to remove the local data (the next command pulls everything again), or pass --ephemeral to run this command without local data.",
  );
  expect(existsSync(join(directory, "lock"))).toBe(false);
  expect(statSync(join(directory, "state.db")).size).toBe(8192);
});

test("native AEAD encrypted blobs interoperate byte-for-byte with WebCrypto", async () => {
  const dataDir = dataDirectory();
  const request = { dataDir, target: "staging" } as const;
  const location = storeLocation(
    dataDir,
    request.target,
    IDENTITY.signingFingerprint,
  );
  const nativePayload = new TextEncoder().encode("written by native Rust AEAD");
  const webPayload = new TextEncoder().encode("written by WebCrypto AEAD");

  const first = await open(request, IDENTITY);
  await first.blobStore.writeBytes("from-native", nativePayload);
  first.close();

  // Open the same blob directory through the default WebCrypto backend (no `aead` option).
  const webStore = wrapEncryptedBlobStore(
    createFileBlobStore({
      assertWritable: () => undefined,
      directory: location.blobDirectory,
      nameKey: deriveStorageKey({
        purpose: "blob-names",
        signingPrivateKey: IDENTITY.signingPrivateKey,
        target: request.target,
      }),
    }),
    {
      key: deriveStorageKey({
        purpose: "blobs",
        signingPrivateKey: IDENTITY.signingPrivateKey,
        target: request.target,
      }),
      namespace: IDENTITY.signingFingerprint,
    },
  );
  expect(await webStore.readBytes("from-native")).toEqual(nativePayload);
  await webStore.writeBytes("from-webcrypto", webPayload);

  // Read back the WebCrypto-written blob through the CLI's native Rust AEAD store.
  const second = await open(request, IDENTITY);
  expect(await second.blobStore.readBytes("from-webcrypto")).toEqual(
    webPayload,
  );
  second.close();
});
