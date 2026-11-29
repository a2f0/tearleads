import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { isEnvFileName } from "./envFileName";
import type {
  MatrixSecretsFile,
  MatrixSecretsFolder,
  MatrixSecretsTree,
} from "./matrixSecretsModel";

/** A secret file is small; anything larger is left out and counted. */
export const MATRIX_SECRETS_MAX_FILE_BYTES = 1024 * 1024;
/** Enough for any secrets folder, and a stop for a mistyped path like `~`. */
export const MATRIX_SECRETS_MAX_ENTRIES = 10_000;

export type MatrixSecretsReadErrorCode =
  | "not-a-directory"
  | "not-found"
  | "too-many-entries";

/** A failure with a `code` and a message meant for the person restoring. */
export class MatrixSecretsReadError extends Error {
  readonly code: MatrixSecretsReadErrorCode;

  constructor(code: MatrixSecretsReadErrorCode, message: string) {
    super(message);
    this.name = "MatrixSecretsReadError";
    this.code = code;
  }
}

export interface MatrixSecretsReadOptions {
  readonly maxEntries?: number | undefined;
  readonly maxFileBytes?: number | undefined;
}

interface Walk {
  /** Holds one file at a time: `maxFileBytes` and one byte to tell it grew. */
  readonly buffer: Uint8Array;
  readonly directory: string;
  entries: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly skipped: {
    hidden: number;
    links: number;
    special: number;
    tooLarge: number;
  };
}

/** Code-unit order, so a tree reads the same on every machine and locale. */
function byName(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/** The bytes as UTF-8 text, or null when they are not text. */
function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// A file swapped for a link after it was listed is refused rather than
// followed, and a pipe swapped in is opened without waiting for a writer.
const OPEN_LISTED_FILE =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Reads a listed file by its descriptor, which is the authority on what it
 * is, and at most one byte past the limit, so one that grew since it was
 * listed is caught without being read whole.
 */
async function readSecretFile(
  walk: Walk,
  absolute: string,
  entry: { readonly name: string; readonly path: string },
): Promise<MatrixSecretsFile | null> {
  const { name, path } = entry;
  const handle = await open(absolute, OPEN_LISTED_FILE);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      walk.skipped.special += 1;
      return null;
    }
    let length = 0;
    while (length < walk.buffer.byteLength) {
      const { bytesRead } = await handle.read(
        walk.buffer,
        length,
        walk.buffer.byteLength - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > walk.maxFileBytes) {
      walk.skipped.tooLarge += 1;
      return null;
    }
    const bytes = walk.buffer.slice(0, length);
    const modifiedAt = info.mtime.toISOString();
    const text = decodeText(bytes);
    if (text === null) return { bytes, kind: "binary", modifiedAt, name, path };
    const kind = isEnvFileName(name) ? "env" : "text";
    return { kind, modifiedAt, name, path, text };
  } finally {
    await handle.close();
  }
}

interface FolderContents {
  readonly files: MatrixSecretsFile[];
  readonly folders: MatrixSecretsFolder[];
}

/** Reads one entry of a folder into `into`, or counts why it is left out. */
async function readEntry(
  walk: Walk,
  parent: { readonly absolute: string; readonly path: string },
  name: string,
  into: FolderContents,
): Promise<void> {
  // Every dot entry, a `.env` file too: metadata such as `._app.env` and
  // editor swap files such as `.app.env.swp` are named like `.env` files.
  if (name.startsWith(".")) {
    walk.skipped.hidden += 1;
    return;
  }
  const absolute = join(parent.absolute, name);
  const path = parent.path ? `${parent.path}/${name}` : name;
  const info = await lstat(absolute);
  if (info.isSymbolicLink()) {
    walk.skipped.links += 1;
  } else if (info.isDirectory()) {
    into.folders.push(await readFolder(walk, absolute, name, path));
  } else if (!info.isFile()) {
    walk.skipped.special += 1;
  } else if (info.size > walk.maxFileBytes) {
    walk.skipped.tooLarge += 1;
  } else {
    const file = await readSecretFile(walk, absolute, { name, path });
    if (file) into.files.push(file);
  }
}

async function readFolder(
  walk: Walk,
  absolute: string,
  name: string,
  path: string,
): Promise<MatrixSecretsFolder> {
  const contents: FolderContents = { files: [], folders: [] };
  for (const entry of (await readdir(absolute)).sort(byName)) {
    walk.entries += 1;
    if (walk.entries > walk.maxEntries) {
      throw new MatrixSecretsReadError(
        "too-many-entries",
        `${walk.directory} holds more than ${walk.maxEntries} files and folders; is it a matrix-secrets folder?`,
      );
    }
    await readEntry(walk, { absolute, path }, entry, contents);
  }
  return { ...contents, name, path };
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

async function resolveDirectory(directory: string): Promise<string> {
  // Only a missing path is "not found"; a permission or link-loop error
  // reaches the person as it is.
  const resolved = await realpath(directory).catch((error: unknown) => {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  });
  if (resolved === null) {
    throw new MatrixSecretsReadError(
      "not-found",
      `No matrix-secrets folder at ${directory}.`,
    );
  }
  if (!(await stat(resolved)).isDirectory()) {
    throw new MatrixSecretsReadError(
      "not-a-directory",
      `${directory} is a file; pass the matrix-secrets folder.`,
    );
  }
  return resolved;
}

/**
 * Reads a matrix-secrets folder into a tree of folders and files, each
 * sorted by name. It follows a link to the folder itself, but no link inside
 * it, and leaves out every entry named with a leading dot and files over
 * `maxFileBytes`, counting each in `skipped`.
 */
export async function readMatrixSecrets(
  directory: string,
  options: MatrixSecretsReadOptions = {},
): Promise<MatrixSecretsTree> {
  const resolved = await resolveDirectory(directory);
  const maxFileBytes = options.maxFileBytes ?? MATRIX_SECRETS_MAX_FILE_BYTES;
  const walk: Walk = {
    buffer: new Uint8Array(maxFileBytes + 1),
    directory,
    entries: 0,
    maxEntries: options.maxEntries ?? MATRIX_SECRETS_MAX_ENTRIES,
    maxFileBytes,
    skipped: { hidden: 0, links: 0, special: 0, tooLarge: 0 },
  };
  const root = await readFolder(walk, resolved, basename(resolved), "");
  return { root, skipped: { ...walk.skipped } };
}
