import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isEnvFileName } from "./envFileName";
import { MatrixSecretsReadError, readMatrixSecrets } from "./readMatrixSecrets";

const KEYSTORE = new Uint8Array([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02, 0x9f]);
const MODIFIED = new Date("2026-10-22T15:07:10.000Z");

let base: string;
let secrets: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "matrix-secrets-")));
  secrets = join(base, "matrix-secrets");
  const prod = join(secrets, "tearleads", "prod");
  await mkdir(prod, { recursive: true });
  await mkdir(join(secrets, "tearleads", "staging"));
  await mkdir(join(secrets, ".git"));
  await writeFile(join(secrets, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(secrets, ".DS_Store"), new Uint8Array([0, 1, 2]));
  await writeFile(join(secrets, ".env.local"), "LOCAL=1\n");
  // macOS metadata and an editor swap file, both named like .env files.
  await writeFile(join(secrets, "._app.env"), new Uint8Array([0, 5, 22, 7]));
  await writeFile(join(secrets, ".app.env.swp"), "b0VIM\n");
  await mkdir(join(secrets, ".env.d"));
  await writeFile(join(secrets, ".env.d", "inner.env"), "C=3\n");
  await writeFile(join(secrets, "README.md"), "# matrix-secrets\n");
  await writeFile(join(prod, "shared.env"), "# shared\nA=1\n");
  await writeFile(join(prod, "app.env"), "B=2\n");
  await writeFile(join(prod, "bom.env"), "\uFEFFD=4\n");
  await writeFile(join(prod, "binary.env"), new Uint8Array([0x45, 0, 0x3d]));
  await writeFile(join(prod, "AuthKey.p8"), "-----BEGIN-----\nabc\n");
  await writeFile(join(prod, "upload.keystore"), KEYSTORE);
  await writeFile(join(prod, "latin1.txt"), new Uint8Array([0x63, 0xe9]));
  await writeFile(join(prod, "huge.json"), "x".repeat(65));
  await utimes(join(prod, "app.env"), MODIFIED, MODIFIED);
  await symlink(join(secrets, "tearleads"), join(secrets, "linked"));
  await symlink(join(base, "elsewhere.env"), join(prod, "dangling.env"));
});

afterAll(async () => {
  await rm(base, { force: true, recursive: true });
});

describe("readMatrixSecrets", () => {
  test("mirrors the directories and reads each file by kind", async () => {
    const tree = await readMatrixSecrets(secrets, { maxFileBytes: 64 });
    expect(tree.root.name).toBe("matrix-secrets");
    expect(tree.root.path).toBe("");
    expect(tree.root.files.map(({ kind, path }) => [path, kind])).toEqual([
      ["README.md", "text"],
    ]);
    const [tearleads] = tree.root.folders;
    expect(tree.root.folders.map(({ name }) => name)).toEqual(["tearleads"]);
    expect(tearleads?.folders.map(({ path }) => path)).toEqual([
      "tearleads/prod",
      "tearleads/staging",
    ]);
    const [prod, staging] = tearleads?.folders ?? [];
    expect(staging?.files).toEqual([]);
    expect(prod?.files.map(({ kind, name }) => [name, kind])).toEqual([
      ["AuthKey.p8", "text"],
      ["app.env", "env"],
      // Not UTF-8 text, so it is kept whole rather than parsed.
      ["binary.env", "binary"],
      ["bom.env", "env"],
      ["latin1.txt", "binary"],
      ["shared.env", "env"],
      ["upload.keystore", "binary"],
    ]);
    expect(prod?.files[3]).toMatchObject({ text: "D=4\n" });
    expect(prod?.files[1]).toEqual({
      kind: "env",
      modifiedAt: MODIFIED.toISOString(),
      name: "app.env",
      path: "tearleads/prod/app.env",
      text: "B=2\n",
    });
    expect(prod?.files[6]).toMatchObject({
      bytes: KEYSTORE,
      kind: "binary",
      path: "tearleads/prod/upload.keystore",
    });
    // .DS_Store, .app.env.swp, ._app.env, .env.d, .env.local, and .git.
    expect(tree.skipped).toEqual({
      hidden: 6,
      links: 2,
      special: 0,
      tooLarge: 1,
    });
  });

  test("follows a link to the folder and names it after the target", async () => {
    const link = join(base, ".secrets");
    await symlink(join(secrets, "tearleads"), link);
    const tree = await readMatrixSecrets(link);
    expect(tree.root.name).toBe("tearleads");
    expect(tree.root.folders.map(({ name }) => name)).toEqual([
      "prod",
      "staging",
    ]);
  });

  test("refuses a missing path, a file, and a tree too large to be one", async () => {
    const failures: [string, number | undefined, string, string][] = [
      [join(base, "missing"), undefined, "not-found", "No matrix-secrets"],
      [join(secrets, "README.md", "x"), undefined, "not-found", "No matrix"],
      [join(secrets, "README.md"), undefined, "not-a-directory", "is a file"],
      [secrets, 3, "too-many-entries", "more than 3 files and folders"],
    ];
    for (const [path, maxEntries, code, message] of failures) {
      const error = await readMatrixSecrets(path, { maxEntries }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(MatrixSecretsReadError);
      expect(error).toMatchObject({ code });
      expect((error as Error).message).toContain(message);
    }
  });

  test("reports a path it cannot resolve for another reason as it is", async () => {
    const loop = join(base, "loop");
    await symlink(join(base, "loop-back"), loop);
    await symlink(loop, join(base, "loop-back"));
    const error = await readMatrixSecrets(loop).catch((caught) => caught);
    expect(error).not.toBeInstanceOf(MatrixSecretsReadError);
    expect(error).toMatchObject({ code: "ELOOP" });
  });
});

test("isEnvFileName matches the app's .env file names", () => {
  for (const name of [
    ".env",
    ".env.local",
    "app.env",
    "App.ENV",
    "a.env.dev",
  ]) {
    expect(isEnvFileName(name)).toBe(true);
  }
  for (const name of [
    "env",
    "app.envrc",
    "main.tfvars",
    ".envrc",
    "a.env.x.y",
  ]) {
    expect(isEnvFileName(name)).toBe(false);
  }
});
