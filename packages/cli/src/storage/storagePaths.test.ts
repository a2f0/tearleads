import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listStores, resolveDataDir, targetDirectory } from "./storagePaths";

const FINGERPRINT_A = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);

const created: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-paths-"));
  created.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("the data directory follows the platform's convention", () => {
  const homeDir = "/home/sam";
  expect(resolveDataDir({ env: {}, homeDir, platform: "darwin" })).toBe(
    "/home/sam/Library/Application Support/tearleads/cli",
  );
  expect(resolveDataDir({ env: {}, homeDir, platform: "linux" })).toBe(
    "/home/sam/.local/share/tearleads/cli",
  );
  expect(
    resolveDataDir({
      env: { XDG_DATA_HOME: "/data/xdg" },
      homeDir,
      platform: "linux",
    }),
  ).toBe("/data/xdg/tearleads/cli");
  // XDG_DATA_HOME is Linux's convention, and a relative one is ignored.
  expect(
    resolveDataDir({
      env: { XDG_DATA_HOME: "/data/xdg" },
      homeDir,
      platform: "darwin",
    }),
  ).toBe("/home/sam/Library/Application Support/tearleads/cli");
  expect(
    resolveDataDir({
      env: { XDG_DATA_HOME: "relative/xdg" },
      homeDir,
      platform: "linux",
    }),
  ).toBe("/home/sam/.local/share/tearleads/cli");
  expect(resolveDataDir({ env: {}, homeDir, platform: "win32" })).toBeNull();
});

test("TEARLEADS_DATA_DIR replaces the platform's directory", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    expect(
      resolveDataDir({
        env: { TEARLEADS_DATA_DIR: "/srv/tearleads", XDG_DATA_HOME: "/x" },
        homeDir: "/home/sam",
        platform,
      }),
    ).toBe("/srv/tearleads");
  }
  expect(() =>
    resolveDataDir({
      env: { TEARLEADS_DATA_DIR: "data" },
      homeDir: "/home/sam",
      platform: "linux",
    }),
  ).toThrow("TEARLEADS_DATA_DIR must be an absolute path.");
});

test("a target's stores are its fingerprint-named directories", () => {
  const dataDir = temporaryDirectory();
  const target = targetDirectory(dataDir, "staging");
  expect(listStores(dataDir, "staging")).toEqual([]);

  mkdirSync(join(target, FINGERPRINT_B), { recursive: true });
  mkdirSync(join(target, FINGERPRINT_A));
  mkdirSync(join(target, "notes"));
  mkdirSync(join(target, FINGERPRINT_A.toUpperCase().slice(0, 63)));
  writeFileSync(join(target, "c".repeat(64)), "a file, not a store");
  // A link named like a store points somewhere this CLI does not own.
  const elsewhere = temporaryDirectory();
  symlinkSync(elsewhere, join(target, "d".repeat(64)));

  expect(listStores(dataDir, "staging")).toEqual([
    {
      blobDirectory: join(target, FINGERPRINT_A, "blobs"),
      databaseFile: join(target, FINGERPRINT_A, "state.db"),
      directory: join(target, FINGERPRINT_A),
      lockFile: join(target, FINGERPRINT_A, "lock"),
      signingFingerprint: FINGERPRINT_A,
    },
    expect.objectContaining({ signingFingerprint: FINGERPRINT_B }),
  ]);
  expect(listStores(dataDir, "production")).toEqual([]);
});

test("a symbolic link in place of a target directory is refused", () => {
  const dataDir = temporaryDirectory();
  const elsewhere = temporaryDirectory();
  mkdirSync(join(elsewhere, FINGERPRINT_A));
  symlinkSync(elsewhere, targetDirectory(dataDir, "production"));

  expect(() => listStores(dataDir, "production")).toThrow(
    "is a symbolic link; local data must be in a real directory.",
  );
});
