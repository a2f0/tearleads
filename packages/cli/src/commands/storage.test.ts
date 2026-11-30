import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, usage } from "../cli";
import { testContext } from "../cli.testUtils";
import type { TargetName } from "../targets";

const FINGERPRINT = "a".repeat(64);
const KEY = "abandon ability able";

const created: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-storage-"));
  created.push(directory);
  return directory;
}

function writeStore(dataDir: string, target: TargetName): string {
  const directory = join(dataDir, target, FINGERPRINT);
  mkdirSync(join(directory, "blobs"), { recursive: true });
  writeFileSync(join(directory, "state.db"), "x".repeat(3 * 1024 * 1024));
  writeFileSync(join(directory, "blobs", "one.blob"), "x".repeat(1536));
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("storage path prints the target's directory", async () => {
  const dataDir = temporaryDirectory();
  const { context, output } = testContext({ dataDir });

  expect(await runCli(["storage", "path"], context)).toBe(0);
  expect(await runCli(["storage", "path", "--env", "staging"], context)).toBe(
    0,
  );
  expect(output.stdout).toEqual([
    join(dataDir, "production"),
    join(dataDir, "staging"),
  ]);
  // Asking where data would go creates nothing.
  expect(existsSync(join(dataDir, "production"))).toBe(false);
});

test("storage status lists each identity's local data", async () => {
  const dataDir = temporaryDirectory();
  const { context, output } = testContext({ dataDir });

  expect(await runCli(["storage", "status"], context)).toBe(0);
  writeStore(dataDir, "production");
  expect(await runCli(["storage", "status"], context)).toBe(0);

  expect(output.stdout).toEqual([
    "No production local data is saved.",
    FINGERPRINT,
    "  database  3.0 MiB",
    "  blobs     1 file, 1.5 KiB",
  ]);
});

test("storage clear removes local data and keeps the recovery key", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await keyStore.save("production", KEY);
  const production = writeStore(dataDir, "production");
  const staging = writeStore(dataDir, "staging");

  expect(await runCli(["storage", "clear"], context)).toBe(0);
  expect(await runCli(["storage", "clear"], context)).toBe(0);

  expect(output.stdout).toEqual([
    "Removed the production local data of 1 identity.",
    "No production local data was saved.",
  ]);
  expect(existsSync(production)).toBe(false);
  expect(existsSync(staging)).toBe(true);
  expect(keyStore.items.get("production")).toBe(KEY);
});

test("logout removes the target's local data with its key", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await keyStore.save("production", KEY);
  await keyStore.save("staging", KEY);
  const production = writeStore(dataDir, "production");
  const staging = writeStore(dataDir, "staging");

  expect(await runCli(["logout"], context)).toBe(0);
  // Data left behind by an earlier, interrupted logout still goes.
  expect(await runCli(["logout"], context)).toBe(0);

  expect(output.stdout).toEqual([
    "Removed the production recovery key from the Keychain.",
    "Removed the production local data of 1 identity.",
    "No production recovery key was saved.",
  ]);
  expect(existsSync(production)).toBe(false);
  expect(existsSync(staging)).toBe(true);
  expect([...keyStore.items.keys()]).toEqual(["staging"]);
});

test("logout removes the key even when local data cannot be cleared", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await keyStore.save("production", KEY);
  symlinkSync(temporaryDirectory(), join(dataDir, "production"));

  expect(await runCli(["logout"], context)).toBe(1);

  expect(keyStore.items.size).toBe(0);
  expect(output.stdout).toEqual([
    "Removed the production recovery key from the Keychain.",
  ]);
  expect(output.stderr).toEqual([
    `${join(dataDir, "production")} is a symbolic link; local data must be in a real directory.`,
  ]);
});

test("storage needs a data directory, and logout does not", async () => {
  const { context, keyStore, output } = testContext();
  await keyStore.save("production", KEY);

  for (const action of ["path", "status", "clear"]) {
    expect(await runCli(["storage", action], context)).toBe(1);
  }
  expect(await runCli(["logout"], context)).toBe(0);

  const missing =
    "tearleads has no local data directory on this platform. Set TEARLEADS_DATA_DIR to an absolute path to choose one.";
  expect(output.stderr).toEqual([missing, missing, missing]);
  expect(output.stdout).toEqual([
    "Removed the production recovery key from the Keychain.",
  ]);
});

test("storage takes exactly one action and no one-time key", async () => {
  for (const argv of [
    ["storage"],
    ["storage", "wipe"],
    ["storage", "clear", "now"],
  ]) {
    const { context, output } = testContext({
      dataDir: temporaryDirectory(),
    });
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([
      "storage takes one of path, status, clear.",
      usage,
    ]);
  }
  const { context, output } = testContext({ dataDir: temporaryDirectory() });
  expect(await runCli(["storage", "path", "--key-stdin"], context)).toBe(2);
  expect(output.stderr).toEqual([
    "--key-stdin applies to every command but login, logout, and storage.",
  ]);
});
