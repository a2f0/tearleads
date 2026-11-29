import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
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

async function readSecretFile(
  walk: Walk,
  absolute: string,
  entry: { readonly info: Stats; readonly name: string; readonly path: string },
): Promise<MatrixSecretsFile | null> {
  const { info, name, path } = entry;
  if (info.size > walk.maxFileBytes) {
    walk.skipped.tooLarge += 1;
    return null;
  }
  const bytes = new Uint8Array(await readFile(absolute));
  // The file can grow between the size check and the read.
  if (bytes.byteLength > walk.maxFileBytes) {
    walk.skipped.tooLarge += 1;
    return null;
  }
  const modifiedAt = info.mtime.toISOString();
  const text = decodeText(bytes);
  if (text === null) return { bytes, kind: "binary", modifiedAt, name, path };
  const kind = isEnvFileName(name) ? "env" : "text";
  return { kind, modifiedAt, name, path, text };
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
  if (name.startsWith(".") && !isEnvFileName(name)) {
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
  } else {
    const file = await readSecretFile(walk, absolute, { info, name, path });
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

async function resolveDirectory(directory: string): Promise<string> {
  const resolved = await realpath(directory).catch(() => null);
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
 * it, and leaves out hidden entries and files over `maxFileBytes`, counting
 * each in `skipped`.
 */
export async function readMatrixSecrets(
  directory: string,
  options: MatrixSecretsReadOptions = {},
): Promise<MatrixSecretsTree> {
  const resolved = await resolveDirectory(directory);
  const walk: Walk = {
    directory,
    entries: 0,
    maxEntries: options.maxEntries ?? MATRIX_SECRETS_MAX_ENTRIES,
    maxFileBytes: options.maxFileBytes ?? MATRIX_SECRETS_MAX_FILE_BYTES,
    skipped: { hidden: 0, links: 0, special: 0, tooLarge: 0 },
  };
  const root = await readFolder(walk, resolved, basename(resolved), "");
  return { root, skipped: { ...walk.skipped } };
}
