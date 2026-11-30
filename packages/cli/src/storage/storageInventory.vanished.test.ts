import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Fails the sizing of chosen files the way a file removed since the listing
// would, or with another error. Everything else reaches the real file system.
const failures = new Map<string, string>();
const real = { ...realFs };
mock.module("node:fs", () => ({
  ...real,
  lstatSync(...args: Parameters<typeof realFs.lstatSync>) {
    const code = failures.get(String(args[0]));
    if (code) throw Object.assign(new Error(`${code}: lstat`), { code });
    return real.lstatSync(...args);
  },
}));

const { summarizeStores } = await import("./storageInventory");

// Test files can share a process; later ones get the real module back.
afterAll(() => {
  mock.module("node:fs", () => real);
});

const created: string[] = [];
afterEach(() => {
  failures.clear();
  for (const directory of created.splice(0)) {
    real.rmSync(directory, { force: true, recursive: true });
  }
});

test("a blob removed while a store is sized is left out; other errors stop it", () => {
  const dataDir = real.mkdtempSync(join(tmpdir(), "tearleads-cli-vanished-"));
  created.push(dataDir);
  const blobs = join(dataDir, "production", "a".repeat(64), "blobs");
  real.mkdirSync(blobs, { recursive: true });
  real.writeFileSync(join(blobs, "kept.blob"), "12345");
  real.writeFileSync(join(blobs, "gone.blob"), "1234567");

  failures.set(join(blobs, "gone.blob"), "ENOENT");
  expect(summarizeStores(dataDir, "production")).toEqual([
    expect.objectContaining({ blobBytes: 5, blobCount: 1 }),
  ]);

  failures.set(join(blobs, "gone.blob"), "EACCES");
  expect(() => summarizeStores(dataDir, "production")).toThrow("EACCES");
});
