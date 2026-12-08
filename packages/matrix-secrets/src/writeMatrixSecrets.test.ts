import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  MatrixSecretsOutputContents,
  MatrixSecretsOutputFolder,
} from "./matrixSecretsModel";
import { readMatrixSecrets } from "./readMatrixSecrets";
import {
  checkMatrixSecretsTarget,
  MatrixSecretsWriteError,
  writeMatrixSecrets,
} from "./writeMatrixSecrets";

const KEYSTORE = new Uint8Array([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02, 0x9f]);
const NFC_NAME = "caf\u00e9.env".normalize("NFC");
const NFD_NAME = NFC_NAME.normalize("NFD");

const folder = (
  name: string,
  contents: Partial<MatrixSecretsOutputContents>,
): MatrixSecretsOutputFolder => ({
  files: contents.files ?? [],
  folders: contents.folders ?? [],
  name,
});

const TREE: MatrixSecretsOutputContents = {
  files: [{ contents: "# Secrets\n", name: "README.md" }],
  folders: [
    folder("tearleads", {
      folders: [
        folder("prod", {
          files: [
            { contents: "API_KEY=abc123\n", name: "app.env" },
            { contents: "Ω\n", name: "notes.txt" },
            { contents: KEYSTORE, name: "upload.keystore" },
          ],
        }),
        folder("staging", {}),
      ],
    }),
  ],
};

let base: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "matrix-secrets-out-")));
});

afterEach(async () => {
  await rm(base, { force: true, recursive: true });
});

async function writeError(
  directory: string,
  contents: MatrixSecretsOutputContents,
): Promise<MatrixSecretsWriteError> {
  const error = await writeMatrixSecrets(directory, contents).catch(
    (caught: unknown) => caught,
  );
  if (!(error instanceof MatrixSecretsWriteError)) {
    throw new Error(`Expected a MatrixSecretsWriteError, got ${error}`);
  }
  return error;
}

describe("writeMatrixSecrets", () => {
  test("writes the tree private to the user, and reads back the same", async () => {
    const target = join(base, "new", "matrix-secrets");
    // The usual umask, which a 0077 one would hide a loose mode behind.
    const umask = process.umask(0o022);
    try {
      await writeMatrixSecrets(target, TREE);
    } finally {
      process.umask(umask);
    }

    const prod = join(target, "tearleads", "prod");
    expect(await readFile(join(prod, "app.env"), "utf8")).toBe(
      "API_KEY=abc123\n",
    );
    expect(
      new Uint8Array(await readFile(join(prod, "upload.keystore"))),
    ).toEqual(KEYSTORE);
    for (const path of [target, join(target, "tearleads"), prod]) {
      expect((await stat(path)).mode & 0o777).toBe(0o700);
    }
    for (const path of [join(target, "README.md"), join(prod, "notes.txt")]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }

    const { root, skipped } = await readMatrixSecrets(target);
    expect(skipped).toEqual({ hidden: 0, links: 0, special: 0, tooLarge: 0 });
    expect(root.name).toBe("matrix-secrets");
    expect(root.files.map(({ kind, path }) => [path, kind])).toEqual([
      ["README.md", "text"],
    ]);
    const [tearleads] = root.folders;
    expect(tearleads?.folders.map(({ path }) => path)).toEqual([
      "tearleads/prod",
      "tearleads/staging",
    ]);
    expect(
      tearleads?.folders[0]?.files.map((file) => [
        file.path,
        file.kind,
        file.kind === "binary" ? file.bytes : file.text,
      ]),
    ).toEqual([
      ["tearleads/prod/app.env", "env", "API_KEY=abc123\n"],
      ["tearleads/prod/notes.txt", "text", "Ω\n"],
      ["tearleads/prod/upload.keystore", "binary", KEYSTORE],
    ]);
  });

  test("writes into an empty folder, through a link to it", async () => {
    await mkdir(join(base, "matrix-secrets"));
    await symlink(join(base, "matrix-secrets"), join(base, ".secrets"));
    expect(await checkMatrixSecretsTarget(join(base, ".secrets"))).toEqual({
      name: "matrix-secrets",
    });
    await writeMatrixSecrets(join(base, ".secrets"), TREE);
    expect((await readdir(join(base, "matrix-secrets"))).sort()).toEqual([
      "README.md",
      "tearleads",
    ]);
  });

  test("names a missing target after its last path segment", async () => {
    expect(await checkMatrixSecretsTarget(join(base, "a", "b"))).toEqual({
      name: "b",
    });
  });

  test("refuses a folder that holds anything, or a file, and writes nothing", async () => {
    const full = join(base, "full");
    await mkdir(full);
    await writeFile(join(full, ".DS_Store"), "");
    const notEmpty = await writeError(full, TREE);
    expect(notEmpty.code).toBe("not-empty");
    expect(notEmpty.message).toBe(
      `${full} is not empty; export into a new or empty folder, so nothing is overwritten.`,
    );
    expect(await readdir(full)).toEqual([".DS_Store"]);

    await writeFile(join(base, "file"), "x");
    expect((await writeError(join(base, "file"), TREE)).code).toBe(
      "not-a-directory",
    );
  });

  test.each([
    ["", '"tearleads/"'],
    [".", '"tearleads/."'],
    ["..", '"tearleads/.."'],
    ["../escape", '"tearleads/../escape"'],
    ["nul\0", '"tearleads/nul\\u0000"'],
    ["x".repeat(256), `"tearleads/${"x".repeat(256)}"`],
  ])("refuses the name %j before writing anything", async (name, quoted) => {
    const target = join(base, "out");
    const error = await writeError(target, {
      files: [],
      folders: [folder("tearleads", { files: [{ contents: "", name }] })],
    });
    expect(error.code).toBe("invalid-name");
    expect(error.message).toStartWith(`${quoted} cannot be written`);
    expect(await readdir(base)).toEqual([]);
  });

  test.each([
    [["App.env", "app.env"], [], '"App.env" and "app.env"'],
    [["prod"], ["PROD"], '"prod" and "PROD"'],
    // é as one code point, then as e and a combining accent.
    [[NFC_NAME, NFD_NAME], [], `"${NFC_NAME}" and "${NFD_NAME}"`],
  ])(
    "refuses %j and folders %j, which one disk would take as one",
    async (files, folders, pair) => {
      const error = await writeError(join(base, "out"), {
        files: files.map((name) => ({ contents: "", name })),
        folders: folders.map((name) => folder(name, {})),
      });
      expect(error.code).toBe("name-collision");
      expect(error.message).toStartWith(`${pair} would be the same file`);
      expect(await readdir(base)).toEqual([]);
    },
  );

  test("says the target may hold part of the export when a write fails", async () => {
    const target = join(base, "out");
    // Every name is valid, but 20 nested 250-byte names pass any PATH_MAX.
    let deep = folder("x".repeat(250), {});
    for (let depth = 1; depth < 20; depth += 1) {
      deep = folder("x".repeat(250), { folders: [deep] });
    }
    const error = await writeError(target, {
      files: [{ contents: "kept", name: "first.env" }],
      folders: [deep],
    });
    expect(error.code).toBe("incomplete");
    expect(error.message).toEndWith(
      `${target} may hold part of the export; empty it, then run the export again.`,
    );
    expect((await readdir(target)).sort()).toEqual([
      "first.env",
      "x".repeat(250),
    ]);
  });
});
