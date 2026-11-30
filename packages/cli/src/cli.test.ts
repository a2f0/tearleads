import { expect, test } from "bun:test";
import { runCli, usage } from "./cli";
import { testContext } from "./cli.testUtils";
import { type TargetName, targets } from "./targets";

test("help prints usage", async () => {
  for (const argv of [[], ["help"], ["--help"], ["ls", "-h"]]) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(0);
    expect(output.stdout).toEqual([usage]);
  }
});

test("unknown commands, options, and targets are usage errors", async () => {
  for (const argv of [["nope"], ["ls", "extra"], ["ls", "--bogus"]]) {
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
    ["verify-seed"],
    ["storage", "status"],
  ]) {
    const { context, output } = testContext();
    expect(await runCli([...argv, "--ephemeral"], context)).toBe(2);
    expect(output.stderr).toEqual([
      "--ephemeral applies to commands that keep local data: whoami, orgs, ls, seed, and the restore commands.",
    ]);
  }
});

test("--api-url is a one-time-key origin in place of --env", async () => {
  const cases: [string[], string][] = [
    [["verify-seed", "--roster"], "--roster applies to seed."],
    ...[["whoami"], ["seed"], ["verify-seed", "--key-stdin"]].map(
      (argv): [string[], string] => [
        [...argv, "--accept-terms"],
        "--accept-terms applies to register and seed --roster.",
      ],
    ),
    ...[["login"], ["logout"]].map((argv): [string[], string] => [
      [...argv, "--key-stdin"],
      "--key-stdin applies to every command but login, logout, and storage.",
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
  await keyStore.save("development", "abandon ability able");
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
      "--name applies to restore-keepass and restore-matrix-secrets.",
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
  await keyStore.save("production", "abandon ability able");
  const missing = "/nonexistent/tearleads/vault.kdbx";
  expect(await runCli(["restore-keepass", missing], context)).toBe(1);
  expect(output.stderr).toHaveLength(1);
  expect(output.stderr[0]).toContain(missing);
});

test("restore-matrix-secrets reads the folder before signing in", async () => {
  const { context, keyStore, output } = testContext();
  await keyStore.save("production", "abandon ability able");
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
    await keyStore.save("production", "abandon ability able");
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

test("logout removes only the chosen target's key", async () => {
  const { context, keyStore, output } = testContext();
  await keyStore.save("staging", "abandon ability able");

  expect(await runCli(["logout"], context)).toBe(0);
  expect(await runCli(["logout", "--env", "staging"], context)).toBe(0);
  expect(output.stdout).toEqual([
    "No production recovery key was saved.",
    "Removed the staging recovery key from the Keychain.",
  ]);
  expect(keyStore.items.size).toBe(0);
});

test("a malformed recovery key is refused before any request", async () => {
  const { context, keyStore, output } = testContext({
    recoveryKey: "not a key!",
  });

  expect(await runCli(["login"], context)).toBe(1);
  expect(output.stderr[0]).toContain("A recovery key is a list of words");
  expect(keyStore.items.size).toBe(0);
});
