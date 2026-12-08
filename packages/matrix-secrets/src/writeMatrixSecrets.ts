import { constants } from "node:fs";
import { mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type {
  MatrixSecretsOutputContents,
  MatrixSecretsOutputFolder,
} from "./matrixSecretsModel";

export type MatrixSecretsWriteErrorCode =
  | "incomplete"
  | "invalid-name"
  | "name-collision"
  | "not-a-directory"
  | "not-empty";

/** A failure with a `code` and a message meant for the person exporting. */
export class MatrixSecretsWriteError extends Error {
  readonly code: MatrixSecretsWriteErrorCode;

  constructor(
    code: MatrixSecretsWriteErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MatrixSecretsWriteError";
    this.code = code;
  }
}

/** Where an export goes, as `checkMatrixSecretsTarget` found it. */
export interface MatrixSecretsTarget {
  /** The directory's name, after links, as the reader names a root. */
  readonly name: string;
}

// Secrets are the user's alone: the release scripts link a clone's .secrets
// only to folders no one else can write. umask can only narrow these.
const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;
// A path that exists by the time it is written, a link included, is refused
// rather than overwritten or followed.
const CREATE_FILE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW;
// The longest name in bytes that APFS, ext4, and most other disks allow.
const MAX_NAME_BYTES = 255;

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function childPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function isValidName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\0") &&
    Buffer.byteLength(name) <= MAX_NAME_BYTES
  );
}

/**
 * The name two entries share on a disk that ignores case and Unicode
 * normalization, such as macOS's: `App.env` and `app.env` are one file.
 */
function diskName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Refuses a name no disk can hold or two that one would take as one. */
function checkContents(contents: MatrixSecretsOutputContents, path: string) {
  const seen = new Map<string, string>();
  for (const { name } of [...contents.files, ...contents.folders]) {
    const at = childPath(path, name);
    if (!isValidName(name)) {
      throw new MatrixSecretsWriteError(
        "invalid-name",
        `${JSON.stringify(at)} cannot be written: a file or folder name must be one path segment, not . or .., with no / and at most ${MAX_NAME_BYTES} bytes.`,
      );
    }
    const other = seen.get(diskName(name));
    if (other !== undefined) {
      throw new MatrixSecretsWriteError(
        "name-collision",
        `${JSON.stringify(childPath(path, other))} and ${JSON.stringify(at)} would be the same file on a disk such as macOS's, which ignores case and how accents are encoded; rename one.`,
      );
    }
    seen.set(diskName(name), name);
  }
  for (const folder of contents.folders) {
    checkContents(folder, childPath(path, folder.name));
  }
}

/**
 * Checks that `directory` can take an export: it is missing, or an empty
 * directory (or a link to one). Writes nothing, so a command can check
 * before it signs in.
 */
export async function checkMatrixSecretsTarget(
  directory: string,
): Promise<MatrixSecretsTarget> {
  const resolved = await realpath(directory).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (resolved === null) return { name: basename(resolve(directory)) };
  if (!(await stat(resolved)).isDirectory()) {
    throw new MatrixSecretsWriteError(
      "not-a-directory",
      `${directory} is a file; pass a folder to export into.`,
    );
  }
  if ((await readdir(resolved)).length > 0) {
    throw new MatrixSecretsWriteError(
      "not-empty",
      `${directory} is not empty; export into a new or empty folder, so nothing is overwritten.`,
    );
  }
  return { name: basename(resolved) };
}

async function writeContents(
  absolute: string,
  contents: MatrixSecretsOutputContents,
): Promise<void> {
  for (const file of contents.files) {
    const handle = await open(
      `${absolute}/${file.name}`,
      CREATE_FILE,
      FILE_MODE,
    );
    try {
      await handle.writeFile(file.contents);
    } finally {
      await handle.close();
    }
  }
  for (const folder of contents.folders) {
    await writeFolder(absolute, folder);
  }
}

async function writeFolder(parent: string, folder: MatrixSecretsOutputFolder) {
  const absolute = `${parent}/${folder.name}`;
  // Not recursive, so a folder that is already there is refused.
  await mkdir(absolute, { mode: FOLDER_MODE });
  await writeContents(absolute, folder);
}

/**
 * Writes a tree of folders and files into `directory`, which must be
 * missing (it is made, with any missing parents) or an empty directory. It
 * checks every name first, and writes nothing if one is invalid or two would
 * be one entry on a disk that ignores case. Folders it makes are `0700` and
 * files `0600`, each created new: nothing is overwritten and no link inside
 * is followed. An empty `directory` that exists keeps its own mode.
 */
export async function writeMatrixSecrets(
  directory: string,
  contents: MatrixSecretsOutputContents,
): Promise<void> {
  checkContents(contents, "");
  await checkMatrixSecretsTarget(directory);
  await mkdir(directory, { mode: FOLDER_MODE, recursive: true });
  try {
    await writeContents(await realpath(directory), contents);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MatrixSecretsWriteError(
      "incomplete",
      `${reason} ${directory} may hold part of the export; empty it, then run the export again.`,
      { cause: error },
    );
  }
}
