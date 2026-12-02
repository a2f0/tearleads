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
import { saveTestIdentity, testContext } from "../cli.testUtils";
import type { TargetName } from "../targets";

const FINGERPRINT = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);
const KEY = "abandon ability able";
const KEY_B = "about above absent";

const created: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-storage-"));
  created.push(directory);
  return directory;
}

function writeStore(
  dataDir: string,
  target: TargetName,
  fingerprint = FINGERPRINT,
): string {
  const directory = join(dataDir, target, fingerprint);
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

test("storage clear removes local data and keeps the recovery keys", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await saveTestIdentity(keyStore, "production", KEY, {
    signingFingerprint: FINGERPRINT,
  });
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
  expect(await keyStore.read("production", FINGERPRINT)).toBe(KEY);
  expect(keyStore.indexes.has("production")).toBe(true);
});

test("logout removes only that identity's local data and leaves other identities intact", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await saveTestIdentity(keyStore, "production", KEY, {
    label: "work",
    signingFingerprint: FINGERPRINT,
  });
  await saveTestIdentity(keyStore, "production", KEY_B, {
    label: "personal",
    signingFingerprint: FINGERPRINT_B,
  });
  await saveTestIdentity(keyStore, "staging", KEY, {
    signingFingerprint: FINGERPRINT,
  });
  const prodA = writeStore(dataDir, "production", FINGERPRINT);
  const prodB = writeStore(dataDir, "production", FINGERPRINT_B);
  const staging = writeStore(dataDir, "staging", FINGERPRINT);

  // Active is personal (FINGERPRINT_B); logout removes only personal.
  expect(await runCli(["logout"], context)).toBe(0);
  expect(existsSync(prodB)).toBe(false);
  expect(existsSync(prodA)).toBe(true);
  expect(existsSync(staging)).toBe(true);
  expect(await keyStore.read("production", FINGERPRINT)).toBe(KEY);
  expect(await keyStore.read("production", FINGERPRINT_B)).toBeNull();
  expect(output.stdout).toEqual([
    `Removed the production recovery key for ${FINGERPRINT_B.slice(0, 12)} (personal) from the Keychain.`,
    "No active identity for production (1 saved identity). Run `tearleads switch <identity> --env production` to choose one.",
    `Removed the production local data of identity ${FINGERPRINT_B.slice(0, 12)}.`,
  ]);

  // Removing the remaining production identity clears its data too.
  output.stdout.length = 0;
  expect(await runCli(["logout", "work"], context)).toBe(0);
  // Repeating logout once no identities remain still succeeds quietly.
  expect(await runCli(["logout"], context)).toBe(0);
  expect(output.stdout).toEqual([
    `Removed the production recovery key for ${FINGERPRINT.slice(0, 12)} (work) from the Keychain.`,
    `Removed the production local data of identity ${FINGERPRINT.slice(0, 12)}.`,
    "No production recovery key was saved.",
  ]);
  expect(existsSync(prodA)).toBe(false);
  expect(existsSync(staging)).toBe(true);
  expect([...keyStore.items.keys()]).toEqual([`staging:${FINGERPRINT}`]);
});

test("logout --all removes every identity and all local data for the target", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await saveTestIdentity(keyStore, "production", KEY, {
    signingFingerprint: FINGERPRINT,
  });
  await saveTestIdentity(keyStore, "production", KEY_B, {
    signingFingerprint: FINGERPRINT_B,
  });
  const prodA = writeStore(dataDir, "production", FINGERPRINT);
  const prodB = writeStore(dataDir, "production", FINGERPRINT_B);
  const staging = writeStore(dataDir, "staging", FINGERPRINT);

  expect(await runCli(["logout", "--all"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Removed 2 production recovery keys from the Keychain.",
    "Removed the production local data of 2 identities.",
  ]);
  expect(existsSync(prodA)).toBe(false);
  expect(existsSync(prodB)).toBe(false);
  expect(existsSync(staging)).toBe(true);
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});

test("logout removes the key even when local data cannot be cleared", async () => {
  const dataDir = temporaryDirectory();
  const { context, keyStore, output } = testContext({ dataDir });
  await saveTestIdentity(keyStore, "production", KEY, {
    signingFingerprint: FINGERPRINT,
  });
  symlinkSync(temporaryDirectory(), join(dataDir, "production"));

  expect(await runCli(["logout"], context)).toBe(1);

  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
  expect(output.stdout).toEqual([
    `Removed the production recovery key for ${FINGERPRINT.slice(0, 12)} from the Keychain.`,
  ]);
  expect(output.stderr).toEqual([
    `${join(dataDir, "production")} is a symbolic link; local data must be in a real directory.`,
  ]);
});

test("storage needs a data directory, and logout does not", async () => {
  const { context, keyStore, output } = testContext();
  await saveTestIdentity(keyStore, "production", KEY, {
    signingFingerprint: FINGERPRINT,
  });

  for (const action of ["path", "status", "clear"]) {
    expect(await runCli(["storage", action], context)).toBe(1);
  }
  expect(await runCli(["logout"], context)).toBe(0);

  const missing =
    "tearleads has no local data directory on this platform. Set TEARLEADS_DATA_DIR to an absolute path to choose one.";
  expect(output.stderr).toEqual([missing, missing, missing]);
  expect(output.stdout).toEqual([
    `Removed the production recovery key for ${FINGERPRINT.slice(0, 12)} from the Keychain.`,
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
    "--key-stdin applies to commands that sign in, not login, logout, identities, switch, restore, or storage.",
  ]);
});
