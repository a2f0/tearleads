import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli";
import { saveTestIdentity, testContext } from "../cli.testUtils";

let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "export-keepass-"));
});

afterAll(async () => {
  await rm(base, { force: true, recursive: true });
});

test("export-keepass takes one file, and --name", async () => {
  const cases: [string[], string][] = [
    [["export-keepass"], "export-keepass needs the .kdbx file to export into."],
    // An unset shell variable must not name the current directory.
    [
      ["export-keepass", ""],
      "export-keepass needs the .kdbx file to export into; got an empty path.",
    ],
    [
      ["export-keepass", "my", "vault.kdbx"],
      "export-keepass takes one .kdbx file; quote a path that has spaces.",
    ],
    [
      ["export-keepass", "out.kdbx", "--key-file", "vault.keyx"],
      "--key-file applies to restore-keepass.",
    ],
    [
      ["export-keepass", "out.kdbx", "--force"],
      "--force applies to backup, restore, and seed-sync-refusals.",
    ],
  ];
  for (const [argv, message] of cases) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr[0]).toBe(message);
  }
});

test("export-keepass checks the file before signing in", async () => {
  const taken = join(base, "taken.kdbx");
  await writeFile(taken, "old");
  const cases: [string, string][] = [
    [
      taken,
      `${taken} already exists; export to a new file, so nothing is overwritten.`,
    ],
    [
      join(base, "missing", "vault.kdbx"),
      `No folder at ${join(base, "missing")} to write vault.kdbx into.`,
    ],
  ];
  for (const [file, message] of cases) {
    // No saved key: a session would fail differently.
    const { context, output } = testContext();
    expect(await runCli(["export-keepass", file], context)).toBe(1);
    expect(output.stderr).toEqual([message]);
  }
});

test("export-keepass asks for a confirmed password before signing in", async () => {
  const file = join(base, "vault.kdbx");
  const { context, output } = testContext();
  expect(await runCli(["export-keepass", file], context)).toBe(1);
  expect(output.stderr).toEqual([
    "Not signed in to production. Run `tearleads login --env production` first.",
  ]);

  // A saved key that cannot sign in: a session would fail differently.
  const prompts: string[] = [];
  const answered = async (
    answers: readonly string[],
    stdinIsTerminal = true,
  ) => {
    prompts.length = 0;
    const prompted = testContext({ stdinIsTerminal });
    await saveTestIdentity(
      prompted.keyStore,
      "production",
      "abandon ability able",
    );
    const remaining = [...answers];
    const context = {
      ...prompted.context,
      readPassword: async (prompt: string) => {
        prompts.push(prompt);
        return remaining.shift() ?? "";
      },
    };
    expect(await runCli(["export-keepass", file], context)).toBe(1);
    return prompted.output.stderr;
  };
  expect(await answered([""])).toEqual([
    "Enter a master password for the new database.",
  ]);
  expect(await answered(["one", "two"])).toEqual([
    "The master passwords do not match.",
  ]);
  expect(prompts).toEqual([
    "New master password: ",
    "Confirm master password: ",
  ]);

  // Piped, the password is read once: there is no one to confirm it.
  expect(await answered(["one", "two"], false)).not.toContain(
    "The master passwords do not match.",
  );
  expect(prompts).toEqual(["New master password: "]);

  // Piped stdin carries the recovery key or the password, not both.
  const piped = testContext({ stdinIsTerminal: false });
  expect(
    await runCli(["export-keepass", file, "--key-stdin"], piped.context),
  ).toBe(1);
  expect(piped.output.stderr).toEqual([
    "export-keepass --key-stdin reads the recovery key and then the new master password, so it needs a terminal: piped stdin carries only one of them.",
  ]);
  expect(await readdir(base)).not.toContain("vault.kdbx");
});
