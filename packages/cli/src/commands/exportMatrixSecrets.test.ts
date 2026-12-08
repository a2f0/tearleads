import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli";
import { saveTestIdentity, testContext } from "../cli.testUtils";

let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "export-matrix-secrets-"));
});

afterAll(async () => {
  await rm(base, { force: true, recursive: true });
});

test("export-matrix-secrets takes one folder, and --name", async () => {
  const cases: [string[], string][] = [
    [
      ["export-matrix-secrets"],
      "export-matrix-secrets needs the folder to export into.",
    ],
    // An unset shell variable must not name the current directory.
    [
      ["export-matrix-secrets", ""],
      "export-matrix-secrets needs the folder to export into; got an empty path.",
    ],
    [
      ["export-matrix-secrets", "matrix", "secrets"],
      "export-matrix-secrets takes one folder; quote a path that has spaces.",
    ],
    [
      ["export-matrix-secrets", "out", "--key-file", "vault.keyx"],
      "--key-file applies to restore-keepass.",
    ],
    [
      ["export-matrix-secrets", "out", "--force"],
      "--force applies to backup, restore, and seed-sync-refusals.",
    ],
  ];
  for (const [argv, message] of cases) {
    const { context, output } = testContext();
    expect(await runCli(argv, context)).toBe(2);
    expect(output.stderr[0]).toBe(message);
  }
});

test("export-matrix-secrets checks the folder before signing in", async () => {
  const full = join(base, "full");
  await mkdir(full);
  await writeFile(join(full, "app.env"), "A=1\n");
  const file = join(base, "file");
  await writeFile(file, "");
  const cases: [string, string][] = [
    [
      full,
      `${full} is not empty; export into a new or empty folder, so nothing is overwritten.`,
    ],
    [file, `${file} is a file; pass a folder to export into.`],
  ];
  for (const [directory, message] of cases) {
    // No saved key: a session would fail differently.
    const { context, output } = testContext();
    expect(await runCli(["export-matrix-secrets", directory], context)).toBe(1);
    expect(output.stderr).toEqual([message]);
  }
  expect(await readdir(full)).toEqual(["app.env"]);
});

test("export-matrix-secrets signs in only when the folder can take the export", async () => {
  const missing = join(base, "missing", "matrix-secrets");
  const { context, output } = testContext();
  expect(await runCli(["export-matrix-secrets", missing], context)).toBe(1);
  expect(output.stderr).toEqual([
    "Not signed in to production. Run `tearleads login --env production` first.",
  ]);

  // The typed key is refused as malformed, so it was asked for.
  const typed = testContext({ recoveryKey: "not a key!" });
  await saveTestIdentity(typed.keyStore, "production", "abandon ability able");
  expect(
    await runCli(
      ["export-matrix-secrets", missing, "--key-stdin"],
      typed.context,
    ),
  ).toBe(1);
  expect(typed.output.stderr[0]).toStartWith(
    "A recovery key is a list of words",
  );
  expect(await readdir(base)).not.toContain("missing");
});
