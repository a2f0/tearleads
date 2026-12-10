import { expect, test } from "bun:test";
import { commandNameFromArgv, runCli, usage } from "./cli";
import { saveTestIdentity, testContext } from "./cli.testUtils";
import { type TargetName, targets } from "./targets";

const FP_A = `aaaa11112222${"a".repeat(52)}`;
const FP_B = `bbbb33334444${"b".repeat(52)}`;
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

test("help prints usage", async () => {
  for (const argv of [[], ["help"], ["--help"], ["ls", "-h"]]) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(0);
    expect(output.stdout).toEqual([usage]);
  }
});

test("unknown commands, options, and targets are usage errors", async () => {
  for (const argv of [
    ["nope"],
    ["ls", "extra"],
    ["identities", "extra"],
    ["ls", "--bogus"],
  ]) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr.at(-1)).toBe(usage);
  }
  const { context, output } = testContext();
  expect(await runCli(["whoami", "--env", "dev"], context)).toBe(2);
  expect(output.stderr).toEqual([
    "Unknown --env dev; use production, staging, or development.",
  ]);
});

test("--ephemeral applies only to commands that keep local data", async () => {
  for (const argv of [
    ["login"],
    ["logout"],
    ["register"],
    ["restore", "archive.tbu"],
    ["identities"],
    ["switch", "aaaa"],
    ["verify-seed"],
    ["seed-sync-refusals"],
    ["export-keepass", "out.kdbx"],
    ["export-matrix-secrets", "out"],
    ["storage", "status"],
  ]) {
    const { context, output } = testContext();
    expect(await runCli([...argv, "--ephemeral"], context)).toBe(2);
    expect(output.stderr).toEqual([
      "--ephemeral applies to commands that keep local data: whoami, orgs, ls, seed, backup, and the import restore commands.",
    ]);
  }
});

test("multi-identity commands and flags reject invalid combinations", async () => {
  const operandErrors: [string[], string][] = [
    [["switch"], "switch needs an identity (fingerprint prefix or label)."],
    [
      ["switch", "my", "account"],
      "switch takes one identity; quote a label that has spaces.",
    ],
    [["switch", "   "], "switch needs a non-empty identity."],
    [
      ["logout", "my", "account"],
      "logout takes at most one identity; quote a label that has spaces.",
    ],
    [["logout", "   "], "logout needs a non-empty identity."],
  ];
  for (const [argv, message] of operandErrors) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([message, usage]);
  }

  const flagErrors: [string[], string][] = [
    [["whoami", "--all"], "--all applies to logout."],
    [
      ["logout", "work", "--all"],
      "Use either an identity or --all with logout.",
    ],
    [
      ["logout", "--identity", "work", "--all"],
      "Use either an identity or --all with logout.",
    ],
    [
      ["logout", "work", "--identity", "work"],
      "Pass the identity to logout either as an argument or with --identity, not both.",
    ],
    [["whoami", "--label", "work"], "--label applies to login and register."],
    [
      ["register", "--key-stdin", "--label", "work"],
      "--label cannot be used with --key-stdin.",
    ],
    [["login", "--label", "   "], "--label cannot be empty."],
    [
      ["login", "--label", "a".repeat(64)],
      "--label cannot be a 64-character hex fingerprint.",
    ],
    [
      ["login", "--identity", "work"],
      "--identity applies to commands that use a saved identity (not login, register, identities, switch, or storage).",
    ],
    [
      ["identities", "--identity", "work"],
      "--identity applies to commands that use a saved identity (not login, register, identities, switch, or storage).",
    ],
    [
      ["switch", "work", "--identity", "work"],
      "--identity applies to commands that use a saved identity (not login, register, identities, switch, or storage).",
    ],
    [
      ["storage", "status", "--identity", "work"],
      "--identity applies to commands that use a saved identity (not login, register, identities, switch, or storage).",
    ],
    [
      ["whoami", "--identity", "work", "--key-stdin"],
      "Use either --identity or --key-stdin.",
    ],
    [["whoami", "--identity", "   "], "--identity cannot be empty."],
  ];
  for (const [argv, message] of flagErrors) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([message]);
  }
});

test("--api-url is a one-time-key origin in place of --env", async () => {
  const cases: [string[], string][] = [
    [["verify-seed", "--roster"], "--roster applies to seed."],
    ...[["whoami"], ["seed"], ["verify-seed", "--key-stdin"]].map(
      (argv): [string[], string] => [
        [...argv, "--accept-terms"],
        "--accept-terms applies to register, seed --roster, and seed-sync-refusals.",
      ],
    ),
    ...[
      ["login"],
      ["logout"],
      ["identities"],
      ["restore", "archive.tbu"],
      ["switch", "aaaa"],
    ].map((argv): [string[], string] => [
      [...argv, "--key-stdin"],
      "--key-stdin applies to commands that sign in, not login, logout, identities, switch, restore, or storage.",
    ]),
    [
      ["seed", "--api-url", "http://127.0.0.1:1"],
      "--api-url needs --key-stdin.",
    ],
    [
      [
        "seed",
        "--key-stdin",
        "--env",
        "staging",
        "--api-url",
        "http://127.0.0.1:1",
      ],
      "Use either --env or --api-url.",
    ],
    ...[
      "ftp://127.0.0.1",
      "http://127.0.0.1:1/api",
      "http://127.0.0.1:1/?q",
      "http://user@127.0.0.1:1",
      "http://api.example.com",
      "localhost:1",
    ].map((url): [string[], string] => [
      ["register", "--key-stdin", "--api-url", url],
      `--api-url ${url} is not an https origin, or an http origin on a loopback host such as http://127.0.0.1:3001.`,
    ]),
  ];
  for (const [argv, message] of cases) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr).toEqual([message]);
  }
});

test("--env development resolves the local API", async () => {
  const { context, keyStore, output } = testContext();
  await saveTestIdentity(keyStore, "development", "abandon ability able");
  const requested: string[] = [];
  // Stops at URL resolution, before the session makes any request.
  const resolving = {
    ...context,
    apiBaseUrl: (target: TargetName) => {
      requested.push(target);
      throw new Error(`resolved ${targets[target]}`);
    },
  };

  expect(await runCli(["whoami", "--env", "development"], resolving)).toBe(1);
  expect(requested).toEqual(["development"]);
  expect(output.stderr).toEqual(["resolved http://localhost:3001"]);
});

test("restore commands take one path, and only they take --name and --key-file", async () => {
  const cases: [string[], string][] = [
    [["restore-keepass"], "restore-keepass needs the .kdbx file to restore."],
    [
      ["restore-keepass", "--name", "Vault"],
      "restore-keepass needs the .kdbx file to restore.",
    ],
    [
      ["restore-keepass", "My", "Vault.kdbx"],
      "restore-keepass takes one .kdbx file; quote a path that has spaces.",
    ],
    [
      ["restore-matrix-secrets"],
      "restore-matrix-secrets needs the matrix-secrets folder to restore.",
    ],
    [
      ["restore-matrix-secrets", "matrix", "secrets"],
      "restore-matrix-secrets takes one matrix-secrets folder; quote a path that has spaces.",
    ],
    [
      ["ls", "--name", "Vault"],
      "--name applies to restore-keepass, restore-matrix-secrets, export-keepass, and export-matrix-secrets.",
    ],
    [
      ["whoami", "--key-file", "vault.keyx"],
      "--key-file applies to restore-keepass.",
    ],
    [
      ["restore-matrix-secrets", "secrets", "--key-file", "vault.keyx"],
      "--key-file applies to restore-keepass.",
    ],
  ];
  for (const [argv, message] of cases) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr[0]).toBe(message);
  }
});

test("restore-keepass reads the file before asking for a password", async () => {
  const { context, keyStore, output } = testContext();
  await saveTestIdentity(keyStore, "production", "abandon ability able");
  const missing = "/nonexistent/tearleads/vault.kdbx";
  expect(await runCli(["restore-keepass", missing], context)).toBe(1);
  expect(output.stderr).toHaveLength(1);
  expect(output.stderr[0]).toContain(missing);
});

test("restore-matrix-secrets reads the folder before signing in", async () => {
  const { context, keyStore, output } = testContext();
  await saveTestIdentity(keyStore, "production", "abandon ability able");
  const missing = "/nonexistent/tearleads/matrix-secrets";
  expect(await runCli(["restore-matrix-secrets", missing], context)).toBe(1);
  expect(output.stderr).toEqual([`No matrix-secrets folder at ${missing}.`]);
});

test("commands that need a session ask for login first", async () => {
  for (const argv of [
    ["whoami"],
    ["orgs"],
    ["ls"],
    ["seed"],
    // Before the file is read or the master password asked for.
    ["restore-keepass", "/nonexistent/tearleads/vault.kdbx"],
    ["restore-matrix-secrets", "/nonexistent/tearleads/matrix-secrets"],
  ]) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(1);
    expect(output.stderr).toEqual([
      "Not signed in to production. Run `tearleads login --env production` first.",
    ]);
  }
});

test("--key-stdin asks for the key instead of reading the saved one", async () => {
  for (const argv of [
    ["whoami"],
    ["orgs"],
    ["ls"],
    ["seed"],
    ["verify-seed"],
    ["restore-keepass", "/nonexistent/tearleads/vault.kdbx"],
    ["restore-matrix-secrets", "/nonexistent/tearleads/matrix-secrets"],
  ]) {
    // The saved key would sign in; the typed one is refused as malformed.
    const { context, keyStore, output } = testContext({
      recoveryKey: "not a key!",
    });
    await saveTestIdentity(keyStore, "production", "abandon ability able");
    expect(await runCli([...argv, "--key-stdin"], context)).toBe(1);
    expect(output.stderr).toHaveLength(1);
    expect(output.stderr[0]).toStartWith("A recovery key is a list of words");
  }
});

test("restore-keepass --key-stdin refuses piped stdin before reading a secret", async () => {
  // Neither prompt is answered: reading the key would fail differently.
  const { context, output } = testContext({ stdinIsTerminal: false });
  const argv = ["restore-keepass", "/nonexistent/tearleads/vault.kdbx"];
  expect(await runCli([...argv, "--key-stdin"], context)).toBe(1);
  expect(output.stderr).toEqual([
    "restore-keepass --key-stdin reads the recovery key and then the master password, so it needs a terminal: piped stdin carries only one of them.",
  ]);
});

test("identities and switch list and change the active identity per target", async () => {
  const { context, keyStore, output } = testContext();

  expect(await runCli(["identities"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "No saved identities for production. Run `tearleads login --env production` to add one.",
  ]);

  await saveTestIdentity(keyStore, "production", "key a", {
    label: "work",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveTestIdentity(keyStore, "production", "key b", {
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  output.stdout.length = 0;
  expect(await runCli(["identities"], context)).toBe(0);
  expect(output.stdout).toEqual([
    `  aaaa11112222  ${USER_A}  work`,
    `* bbbb33334444  ${USER_B}`,
  ]);

  output.stdout.length = 0;
  expect(await runCli(["switch", "work"], context)).toBe(0);
  expect(await runCli(["switch", "aaaa1111"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Switched active production identity to aaaa11112222 (work).",
    "Active production identity is already aaaa11112222 (work).",
  ]);

  output.stdout.length = 0;
  expect(await runCli(["identities"], context)).toBe(0);
  expect(output.stdout).toEqual([
    `* aaaa11112222  ${USER_A}  work`,
    `  bbbb33334444  ${USER_B}`,
  ]);
});

test("logout removes one identity or every identity on the chosen target", async () => {
  const { context, keyStore, output } = testContext();
  await saveTestIdentity(keyStore, "staging", "key a", {
    label: "work",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveTestIdentity(keyStore, "staging", "key b", {
    label: "personal",
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  expect(await runCli(["logout"], context)).toBe(0);
  expect(
    await runCli(["logout", "--identity", "work", "--env", "staging"], context),
  ).toBe(0);
  expect(await runCli(["logout", "--env", "staging"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "No production recovery key was saved.",
    "Removed the staging recovery key for aaaa11112222 (work) from the Keychain.",
    "Removed the staging recovery key for bbbb33334444 (personal) from the Keychain.",
  ]);
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);

  // logout --all removes multiple identities at once.
  await saveTestIdentity(keyStore, "staging", "key a", {
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveTestIdentity(keyStore, "staging", "key b", {
    signingFingerprint: FP_B,
    userId: USER_B,
  });
  output.stdout.length = 0;
  expect(await runCli(["logout", "--all", "--env", "staging"], context)).toBe(
    0,
  );
  expect(output.stdout).toEqual([
    "Removed 2 staging recovery keys from the Keychain.",
  ]);
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});

test("logout reports missing keys, clears legacy single-key items, and recovers damaged indexes", async () => {
  const { context, keyStore, output } = testContext();

  // Pre-multi-identity single-key item is removed by plain logout even when
  // coexisting with a newly saved identity.
  keyStore.legacyItems.set("production", "legacy key");
  await saveTestIdentity(keyStore, "production", "key a", {
    label: "work",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  expect(await runCli(["logout"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Removed the production recovery key for aaaa11112222 (work) from the Keychain.",
    "Removed the legacy production recovery key from the Keychain.",
  ]);
  expect(keyStore.legacyItems.size).toBe(0);

  // Plain logout with an empty index also removes a legacy single-key item.
  keyStore.legacyItems.set("production", "legacy key");
  output.stdout.length = 0;
  expect(await runCli(["logout"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Removed the legacy production recovery key from the Keychain.",
  ]);
  expect(keyStore.legacyItems.size).toBe(0);

  // Single-identity and --all logout report when key items were already missing.
  await saveTestIdentity(keyStore, "production", "key a", {
    label: "work",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await keyStore.remove("production", FP_A);
  output.stdout.length = 0;
  expect(await runCli(["logout", "work"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Removed aaaa11112222 (work) from production (no recovery key was found in the Keychain).",
  ]);

  await saveTestIdentity(keyStore, "production", "key a", {
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await keyStore.remove("production", FP_A);
  output.stdout.length = 0;
  expect(await runCli(["logout", "--all"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "Removed 1 saved production identity (no recovery keys were found in the Keychain).",
  ]);

  // Damaged index is cleared by logout --all, salvaging discoverable keys and warning.
  await keyStore.save("staging", FP_A, "key a");
  await keyStore.saveIndex(
    "staging",
    `v1.${Buffer.from(`{"broken":"${FP_A}"`).toString("base64url")}`,
  );
  keyStore.legacyItems.set("staging", "legacy staging key");
  output.stdout.length = 0;
  expect(await runCli(["logout", "--all", "--env", "staging"], context)).toBe(
    0,
  );
  expect(output.stdout).toEqual([
    "Removed the damaged staging saved-identities index from the Keychain.",
    "Removed 2 staging recovery keys from the Keychain.",
    "Other staging recovery keys that could not be read from the damaged index may remain under com.tearleads.cli.recovery-key in the Keychain.",
  ]);
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.has("staging")).toBe(false);
  expect(keyStore.legacyItems.has("staging")).toBe(false);
});

test("commandNameFromArgv reads the command positional, not option values or operands", () => {
  expect(commandNameFromArgv(["--env", "staging", "seed"])).toBe("seed");
  expect(commandNameFromArgv(["login", "--label", "seed"])).toBe("login");
  expect(commandNameFromArgv(["switch", "seed"])).toBe("switch");
  expect(commandNameFromArgv(["whoami", "--identity", "restore-keepass"])).toBe(
    "whoami",
  );
  expect(commandNameFromArgv(["--bogus", "seed"])).toBeUndefined();
});

test("a malformed recovery key is refused before any request", async () => {
  const { context, keyStore, output } = testContext({
    recoveryKey: "not a key!",
  });

  expect(await runCli(["login"], context)).toBe(1);
  expect(output.stderr[0]).toContain("A recovery key is a list of words");
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});
