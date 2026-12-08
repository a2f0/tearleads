/**
 * A matrix-secrets folder as plain records: its directory tree and every
 * file's contents. Every secret is a plain string or byte array, so hold the
 * tree only as long as the restore that needs it.
 */
export interface MatrixSecretsTree {
  /** The top directory. Its name is the directory's own, after links. */
  readonly root: MatrixSecretsFolder;
  /** What the reader left out, by reason. */
  readonly skipped: MatrixSecretsSkipped;
}

export interface MatrixSecretsSkipped {
  /** Entries named with a leading dot: `.DS_Store`, `.git`, `.env`. */
  readonly hidden: number;
  /** Symbolic links, which the reader never follows. */
  readonly links: number;
  /** Sockets, pipes, and devices. */
  readonly special: number;
  /** Files larger than the reader's limit. */
  readonly tooLarge: number;
}

export interface MatrixSecretsFolder {
  readonly name: string;
  /** Relative to the tree's root, `/`-separated; blank for the root. */
  readonly path: string;
  /** Subdirectories, by name. */
  readonly folders: readonly MatrixSecretsFolder[];
  /** Files, by name. */
  readonly files: readonly MatrixSecretsFile[];
}

interface MatrixSecretsFileBase {
  readonly name: string;
  /** Relative to the tree's root, `/`-separated. */
  readonly path: string;
  /** The file's modification time, ISO 8601. */
  readonly modifiedAt: string;
}

/**
 * A UTF-8 file. `env` is one named like a `.env` file, such as `app.env`,
 * whose lines are `NAME=value` assignments; `text` is any other.
 */
export interface MatrixSecretsTextFile extends MatrixSecretsFileBase {
  readonly kind: "env" | "text";
  readonly text: string;
}

/** A file that is not UTF-8 text, such as an Android keystore. */
export interface MatrixSecretsBinaryFile extends MatrixSecretsFileBase {
  readonly kind: "binary";
  readonly bytes: Uint8Array;
}

export type MatrixSecretsFile = MatrixSecretsBinaryFile | MatrixSecretsTextFile;

/**
 * What `writeMatrixSecrets` writes into a directory: its files and
 * subfolders. Names are the entries' own, one path segment each.
 */
export interface MatrixSecretsOutputContents {
  readonly files: readonly MatrixSecretsOutputFile[];
  readonly folders: readonly MatrixSecretsOutputFolder[];
}

export interface MatrixSecretsOutputFolder extends MatrixSecretsOutputContents {
  readonly name: string;
}

export interface MatrixSecretsOutputFile {
  readonly name: string;
  /** Text is written as UTF-8. */
  readonly contents: string | Uint8Array;
}
