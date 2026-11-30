import { afterEach, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { runCli } from "./cli";
import { testContext } from "./cli.testUtils";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { loadIdentityIndex } from "./savedIdentities";

let apiBaseUrl = "";
const requests: string[] = [];
const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-identities-"));
  created.push(directory);
  return directory;
}

beforeAll(async () => {
  await initializeApiDatabase();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      return routeApp.fetch(request);
    },
  });
  apiBaseUrl = server.url.origin;
});

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("multiple identities can be saved, labeled, listed, switched, and overridden per command", async () => {
  const dataDir = temporaryDirectory();
  const accountB = await registerCliTestAccount(apiBaseUrl);
  const seedA = createIdentitySeedPhrase();
  let nextRecoveryKey = seedA;
  const { context, keyStore, output } = testContext({ apiBaseUrl, dataDir });
  const cli = {
    ...context,
    readRecoveryKey: async () => nextRecoveryKey,
  };
  const run = async (...argv: string[]) => {
    output.stdout.length = 0;
    output.stderr.length = 0;
    const exitCode = await runCli(argv, cli);
    return {
      exitCode,
      stderr: [...output.stderr],
      stdout: [...output.stdout],
    };
  };

  // Register A with --label work.
  const regA = await run("register", "--accept-terms", "--label", "work");
  expect(regA.exitCode).toBe(0);
  const indexAfterA = await loadIdentityIndex(keyStore, "production");
  const identityA = indexAfterA.identities[0];
  if (!identityA) throw new Error("expected saved identity A");
  expect(identityA.label).toBe("work");
  expect(indexAfterA.active).toBe(identityA.signingFingerprint);

  // Login B with --label personal; A stays saved and B becomes active.
  nextRecoveryKey = accountB.seedPhrase;
  const loginB = await run("login", "--label", "personal");
  expect(loginB.exitCode).toBe(0);
  expect(loginB.stdout).toEqual([
    `Signed in to production as ${accountB.userId}.`,
    `Saved identity ${accountB.signingFingerprint.slice(0, 12)} (personal) in the Keychain as the active production identity.`,
  ]);

  const listed = await run("identities");
  expect(listed).toEqual({
    exitCode: 0,
    stderr: [],
    stdout: [
      `  ${identityA.signingFingerprint.slice(0, 12)}  ${identityA.userId}  work`,
      `* ${accountB.signingFingerprint.slice(0, 12)}  ${accountB.userId}  personal`,
    ],
  });

  // Active identity is B.
  const whoB = await run("whoami");
  expect(whoB.exitCode).toBe(0);
  expect(whoB.stdout).toContain("label         personal");
  expect(whoB.stdout).toContain(`user          ${accountB.userId}`);
  expect(whoB.stdout).toContain(`fingerprint   ${accountB.signingFingerprint}`);

  // --identity overrides per command (by label and by prefix) without changing active.
  const whoAByLabel = await run("whoami", "--identity", "work");
  expect(whoAByLabel.exitCode).toBe(0);
  expect(whoAByLabel.stdout).toContain("label         work");
  expect(whoAByLabel.stdout).toContain(`user          ${identityA.userId}`);

  const whoAByPrefix = await run(
    "whoami",
    "--identity",
    identityA.signingFingerprint.slice(0, 12),
  );
  expect(whoAByPrefix.exitCode).toBe(0);
  expect(whoAByPrefix.stdout).toContain(`user          ${identityA.userId}`);

  // Active is still B.
  expect((await run("whoami")).stdout).toContain(
    `user          ${accountB.userId}`,
  );

  // Switch active to A by label.
  const switched = await run("switch", "work");
  expect(switched).toEqual({
    exitCode: 0,
    stderr: [],
    stdout: [
      `Switched active production identity to ${identityA.signingFingerprint.slice(0, 12)} (work).`,
    ],
  });
  expect((await run("whoami")).stdout).toContain(
    `user          ${identityA.userId}`,
  );

  // Both identities keep separate local stores under the target directory.
  expect((await run("ls")).exitCode).toBe(0);
  expect((await run("ls", "--identity", "personal")).exitCode).toBe(0);
  const storeDirs = readdirSync(join(dataDir, "production")).sort();
  expect(storeDirs).toEqual(
    [identityA.signingFingerprint, accountB.signingFingerprint].sort(),
  );

  // Duplicate label fails before hitting the API (even for register).
  const beforeRequests = requests.length;
  nextRecoveryKey = createIdentitySeedPhrase();
  const conflict = await run("register", "--accept-terms", "--label", "WORK");
  expect(conflict.exitCode).toBe(1);
  expect(conflict.stderr[0]).toContain('Label "WORK" is already used');
  expect(requests.length).toBe(beforeRequests);

  // Re-login as B without --label keeps its label and makes B active again.
  nextRecoveryKey = accountB.seedPhrase;
  expect((await run("login")).exitCode).toBe(0);
  const afterRelogin = await loadIdentityIndex(keyStore, "production");
  expect(afterRelogin.active).toBe(accountB.signingFingerprint);
  expect(
    afterRelogin.identities.find(
      (entry) => entry.signingFingerprint === accountB.signingFingerprint,
    )?.label,
  ).toBe("personal");

  // Re-login as B with a new --label renames it.
  expect((await run("login", "--label", "home")).exitCode).toBe(0);
  expect((await run("whoami")).stdout).toContain("label         home");

  // Restore commands honor --identity without changing the active identity.
  const secretsDir = join(temporaryDirectory(), "secrets");
  mkdirSync(secretsDir);
  writeFileSync(join(secretsDir, "token"), "secret-value");
  const restored = await run(
    "restore-matrix-secrets",
    secretsDir,
    "--identity",
    "work",
    "--name",
    "Work Secrets",
  );
  expect(restored.exitCode).toBe(0);
  expect((await run("ls", "--identity", "work")).stdout.join("\n")).toContain(
    "Work Secrets",
  );
  expect((await run("ls")).stdout.join("\n")).not.toContain("Work Secrets");
}, 120_000);

test("logout removes one identity's key and local store, or all with --all", async () => {
  const dataDir = temporaryDirectory();
  const accountA = await registerCliTestAccount(apiBaseUrl);
  const accountB = await registerCliTestAccount(apiBaseUrl);
  let nextRecoveryKey = accountA.seedPhrase;
  const { context, keyStore, output } = testContext({ apiBaseUrl, dataDir });
  const cli = {
    ...context,
    readRecoveryKey: async () => nextRecoveryKey,
  };
  const run = async (...argv: string[]) => {
    output.stdout.length = 0;
    output.stderr.length = 0;
    const exitCode = await runCli(argv, cli);
    return {
      exitCode,
      stderr: [...output.stderr],
      stdout: [...output.stdout],
    };
  };

  expect((await run("login", "--label", "alice")).exitCode).toBe(0);
  nextRecoveryKey = accountB.seedPhrase;
  expect((await run("login", "--label", "bob")).exitCode).toBe(0);
  // Also save alice on staging to prove logout stays scoped to one target.
  nextRecoveryKey = accountA.seedPhrase;
  expect(
    (await run("login", "--env", "staging", "--label", "alice-staging"))
      .exitCode,
  ).toBe(0);

  // Populate persistent local stores for both alice and bob on production.
  expect((await run("ls", "--identity", "alice")).exitCode).toBe(0);
  expect((await run("ls")).exitCode).toBe(0);
  const storeA = join(dataDir, "production", accountA.signingFingerprint);
  const storeB = join(dataDir, "production", accountB.signingFingerprint);
  expect(existsSync(storeA)).toBe(true);
  expect(existsSync(storeB)).toBe(true);

  // Logout active (bob): removes only bob's key and store; alice stays intact.
  const logoutBob = await run("logout");
  expect(logoutBob.exitCode).toBe(0);
  expect(existsSync(storeB)).toBe(false);
  expect(existsSync(storeA)).toBe(true);
  expect(
    await keyStore.read("production", accountB.signingFingerprint),
  ).toBeNull();
  expect(await keyStore.read("production", accountA.signingFingerprint)).toBe(
    accountA.seedPhrase,
  );

  // No active identity is selected until the user switches or passes --identity.
  const noActive = await run("whoami");
  expect(noActive.exitCode).toBe(1);
  expect(noActive.stderr[0]).toContain(
    "No active identity for production (1 saved identity).",
  );
  expect((await run("whoami", "--identity", "alice")).exitCode).toBe(0);

  // Re-add bob and then logout --all on production; staging remains untouched.
  nextRecoveryKey = accountB.seedPhrase;
  expect((await run("login", "--label", "bob")).exitCode).toBe(0);
  expect((await run("ls")).exitCode).toBe(0);
  expect(existsSync(storeB)).toBe(true);

  const logoutAll = await run("logout", "--all");
  expect(logoutAll.exitCode).toBe(0);
  expect(logoutAll.stdout).toEqual([
    "Removed 2 production recovery keys from the Keychain.",
    "Removed the production local data of 2 identities.",
  ]);
  expect(existsSync(join(dataDir, "production"))).toBe(false);
  expect(await keyStore.readIndex("production")).toBeNull();
  expect(await keyStore.read("staging", accountA.signingFingerprint)).toBe(
    accountA.seedPhrase,
  );
}, 120_000);

test("a tampered Keychain recovery key that derives another identity is refused before sign-in", async () => {
  const dataDir = temporaryDirectory();
  const accountA = await registerCliTestAccount(apiBaseUrl);
  const accountB = await registerCliTestAccount(apiBaseUrl);
  const { context, keyStore, output } = testContext({
    apiBaseUrl,
    dataDir,
    recoveryKey: accountA.seedPhrase,
  });

  expect(await runCli(["login", "--label", "alice"], context)).toBe(0);
  // Overwrite alice's Keychain entry with bob's recovery key.
  await keyStore.save(
    "production",
    accountA.signingFingerprint,
    accountB.seedPhrase,
  );

  for (const argv of [["whoami"], ["whoami", "--ephemeral"]]) {
    output.stdout.length = 0;
    output.stderr.length = 0;
    const beforeRequests = requests.length;
    expect(await runCli(argv, context)).toBe(1);
    expect(output.stdout).toEqual([]);
    expect(output.stderr).toEqual([
      "The recovery key read for this command belongs to a different identity than the one selected.",
    ]);
    expect(requests.length).toBe(beforeRequests);
  }
  expect(existsSync(join(dataDir, "production"))).toBe(false);
}, 60_000);
