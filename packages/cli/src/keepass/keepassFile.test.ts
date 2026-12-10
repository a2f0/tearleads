import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkKeepassTarget, writeKeepassFile } from "./keepassFile";

let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "keepass-file-"));
  await writeFile(join(base, "taken.kdbx"), "old");
  await symlink(join(base, "nowhere"), join(base, "dangling.kdbx"));
});

afterAll(async () => {
  await rm(base, { force: true, recursive: true });
});

const taken = (file: string) =>
  `${file} already exists; export to a new file, so nothing is overwritten.`;

test("a new file in a folder that exists can take an export", async () => {
  await checkKeepassTarget(join(base, "vault.kdbx"));
});

test("refuses a file or link that is there, or a folder that is not", async () => {
  for (const name of ["taken.kdbx", "dangling.kdbx"]) {
    const file = join(base, name);
    await expect(checkKeepassTarget(file)).rejects.toThrow(taken(file));
  }
  await expect(
    checkKeepassTarget(join(base, "missing", "vault.kdbx")),
  ).rejects.toThrow(
    `No folder at ${join(base, "missing")} to write vault.kdbx into.`,
  );
  await expect(
    checkKeepassTarget(join(base, "taken.kdbx", "vault.kdbx")),
  ).rejects.toThrow(`No folder at ${join(base, "taken.kdbx")}`);
});

test("writes a new file only its owner can read", async () => {
  const file = join(base, "written.kdbx");
  await writeKeepassFile(file, new Uint8Array([1, 2, 3]));
  expect(new Uint8Array(await readFile(file))).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test("never overwrites a file or follows a link made after the check", async () => {
  for (const name of ["taken.kdbx", "dangling.kdbx"]) {
    const file = join(base, name);
    await expect(writeKeepassFile(file, new Uint8Array([1]))).rejects.toThrow(
      taken(file),
    );
  }
  expect(await readFile(join(base, "taken.kdbx"), "utf8")).toBe("old");
  expect(await stat(join(base, "nowhere")).catch(() => null)).toBeNull();
});
