import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BlobBytes, wrapEncryptedBlobStore } from "@tearleads/client-sdk";
import { createFileBlobStore } from "./fileBlobStore";

const created: string[] = [];
const text = (value: string): BlobBytes => new TextEncoder().encode(value);
const read = (bytes: Uint8Array | null) =>
  bytes === null ? null : new TextDecoder().decode(bytes);
const nameFor = (storageKey: string) =>
  `${createHash("sha256").update(storageKey).digest("hex")}.blob`;

function blobDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-blobs-"));
  created.push(directory);
  return directory;
}

function fileStore(directory: string, assertWritable: () => void = () => {}) {
  return createFileBlobStore({ assertWritable, directory });
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a blob is one private file named for its key's hash", async () => {
  const directory = blobDirectory();
  const store = fileStore(directory);
  // A key shaped like a path names a file here, not a place to write.
  const storageKey = "../../outside/attachment:1";
  expect(await store.readBytes(storageKey)).toBeNull();
  expect(await store.openByteSource(storageKey)).toBeNull();

  await store.writeBytes(storageKey, text("first"));

  expect(readdirSync(directory)).toEqual([nameFor(storageKey)]);
  expect(statSync(join(directory, nameFor(storageKey))).mode & 0o777).toBe(
    0o600,
  );
  expect(read(await store.readBytes(storageKey))).toBe("first");

  await store.writeBytes(storageKey, text("second, longer"));
  expect(read(await store.readBytes(storageKey))).toBe("second, longer");
  expect(readdirSync(directory)).toEqual([nameFor(storageKey)]);

  await store.deleteBytes(storageKey);
  await store.deleteBytes(storageKey);
  expect(await store.readBytes(storageKey)).toBeNull();
  expect(readdirSync(directory)).toEqual([]);
});

test("a byte source reads ranges of one version of a blob", async () => {
  const store = fileStore(blobDirectory());
  await store.writeBytes("key", text("0123456789"));
  const source = await store.openByteSource("key");
  if (!source) throw new Error("expected a source");

  expect(source.byteLength).toBe(10);
  expect(read(await source.read(3, 4))).toBe("3456");
  expect(read(await source.read(0, 0))).toBe("");
  await expect(source.read(8, 3)).rejects.toThrow(
    "A blob read is outside the stored blob.",
  );
  await expect(source.read(-1, 1)).rejects.toThrow(
    "A blob read is outside the stored blob.",
  );

  // Replaced or removed, the blob the source opened is gone.
  await store.writeBytes("key", text("abcdefghij"));
  await expect(source.read(0, 10)).rejects.toThrow(
    "A stored blob changed while it was being read.",
  );
  await store.deleteBytes("key");
  await expect(source.read(0, 10)).rejects.toThrow();
});

test("a blob larger than one write chunk round-trips", async () => {
  const store = fileStore(blobDirectory());
  const large = new Uint8Array(6 * 1024 * 1024 + 17);
  for (let index = 0; index < large.byteLength; index += 4096) {
    large[index] = index % 251;
  }

  await store.writeByteSource("large", {
    byteLength: large.byteLength,
    read: async (offset, byteLength) =>
      large.slice(offset, offset + byteLength),
  });

  const stored = await store.readBytes("large");
  expect(stored?.byteLength).toBe(large.byteLength);
  expect(Buffer.from(stored ?? []).equals(Buffer.from(large))).toBe(true);
});

test("a refused write leaves the stored blob and no partial file", async () => {
  const directory = blobDirectory();
  let held = true;
  const store = fileStore(directory, () => {
    if (!held) throw new Error("lost the lock");
  });
  await store.writeBytes("key", text("kept"));

  // The caller's own check, then the store lock's.
  await expect(
    store.writeBytes("key", text("stale"), () => {
      throw new Error("no longer current");
    }),
  ).rejects.toThrow("no longer current");
  held = false;
  await expect(store.writeBytes("key", text("unlocked"))).rejects.toThrow(
    "lost the lock",
  );
  await expect(store.deleteBytes("key")).rejects.toThrow("lost the lock");
  await expect(
    store.writeByteSource("key", {
      byteLength: 4,
      read: async () => {
        throw new Error("source failed");
      },
    }),
  ).rejects.toThrow("source failed");

  expect(readdirSync(directory)).toEqual([nameFor("key")]);
  expect(read(await store.readBytes("key"))).toBe("kept");
  // A failed change does not block the next one.
  held = true;
  await store.writeBytes("key", text("after"));
  expect(read(await store.readBytes("key"))).toBe("after");
});

test("changes to one key run in the order they were made", async () => {
  const directory = blobDirectory();
  const store = fileStore(directory);

  await Promise.all([
    store.writeBytes("key", text("one")),
    store.writeBytes("key", text("two")),
    store.deleteBytes("key"),
    store.writeBytes("key", text("last")),
    store.writeBytes("other", text("separate")),
  ]);

  expect(read(await store.readBytes("key"))).toBe("last");
  expect(read(await store.readBytes("other"))).toBe("separate");
  expect(readdirSync(directory).sort()).toEqual(
    [nameFor("key"), nameFor("other")].sort(),
  );
});

test("opening a store removes writes a killed command left unfinished", () => {
  const directory = blobDirectory();
  const finished = join(directory, nameFor("key"));
  writeFileSync(finished, "whole");
  writeFileSync(`${finished}.tmp.0d0c`, "partial");
  writeFileSync(join(directory, "unrelated.txt"), "not ours");

  fileStore(directory);

  expect(readdirSync(directory).sort()).toEqual(
    [nameFor("key"), "unrelated.txt"].sort(),
  );
});

test("a link in place of a blob is not followed", async () => {
  const directory = blobDirectory();
  const outside = join(blobDirectory(), "outside.txt");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(directory, nameFor("key")));
  const store = fileStore(directory);

  await expect(store.readBytes("key")).rejects.toThrow();
  // A write replaces the link itself and leaves its target alone.
  await store.writeBytes("key", text("inside"));
  expect(read(await store.readBytes("key"))).toBe("inside");
  expect(readFileSync(outside, "utf8")).toBe("outside");
});

test("wrapped for encryption, blobs are unreadable on disk and under another key", async () => {
  const directory = blobDirectory();
  const namespace = "a".repeat(64);
  const secret = "the quick brown fox keeps a secret";
  const encrypted = wrapEncryptedBlobStore(fileStore(directory), {
    key: new Uint8Array(32).fill(1),
    namespace,
  });

  await encrypted.writeBytes("key", text(secret));

  const [name] = readdirSync(directory);
  expect(readdirSync(directory)).toHaveLength(1);
  expect(readFileSync(join(directory, name ?? "")).includes(secret)).toBe(
    false,
  );
  expect(read(await encrypted.readBytes("key"))).toBe(secret);
  const source = await encrypted.openByteSource("key");
  expect(read((await source?.read(4, 5)) ?? null)).toBe("quick");

  const otherKey = wrapEncryptedBlobStore(fileStore(directory), {
    key: new Uint8Array(32).fill(2),
    namespace,
  });
  await expect(otherKey.readBytes("key")).rejects.toMatchObject({
    name: "BlobIntegrityError",
  });
  expect(existsSync(join(directory, name ?? ""))).toBe(true);
});
