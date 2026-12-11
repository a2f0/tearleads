import type { RecoveryKeyStore } from "./recoveryKeyStore";
import type { RegisterSeedShutdown } from "./seedCommandLifetime";
import type { TargetName } from "./targets";
import type { Tracer } from "./trace";

/** Everything a command touches outside the SDK, so tests can supply it. */
export interface CliContext {
  readonly registerShutdown?: RegisterSeedShutdown;
  apiBaseUrl(target: TargetName): string;
  /**
   * The directory local data is kept under, one folder per target; null on a
   * platform with no place for it and no TEARLEADS_DATA_DIR.
   */
  readonly dataDir: string | null;
  readonly keyStore: RecoveryKeyStore;
  readRecoveryKey(prompt: string): Promise<string>;
  /** Reads a password, such as a KeePass master password, without echo. */
  readPassword(prompt: string): Promise<string>;
  /**
   * Asks a question on the terminal and reads one visible answer line; null
   * when there is no terminal to ask. Absent where nothing can be asked.
   */
  readLine?(prompt: string): Promise<string | null>;
  stderr(line: string): void;
  /**
   * Whether stdin is a terminal, which can answer one secret prompt after
   * another. Piped stdin is read whole, so it carries only one secret.
   */
  readonly stdinIsTerminal: boolean;
  stdout(line: string): void;
  /**
   * How long a command waits for another to finish with an account's local
   * data before giving up; the store lock's default when absent.
   */
  readonly storeWaitMs?: number;
  /** Turns on `--trace` without the flag (TEARLEADS_TRACE=1). */
  readonly traceByDefault?: boolean;
}

/** `backup [output-file]` and its options. */
export interface BackupOptions {
  /** `--force`: overwrite an existing output file. */
  readonly force: boolean;
  /** `--no-blobs`: omit attachment bytes from the backup archive. */
  readonly noBlobs: boolean;
  /** `--no-password`: export an unencrypted `.tbu` archive. */
  readonly noPassword: boolean;
  /** `--offline`: export from the local persistent store without contacting the API. */
  readonly offline: boolean;
  /** Destination file or directory path; defaults to the current directory. */
  readonly outputPath?: string | undefined;
}

/** `seed-sync-refusals [output-file]` and its options. */
export interface SeedSyncRefusalsOptions {
  /** `--force`: overwrite an existing output file. */
  readonly force: boolean;
  /** `--no-password`: export an unencrypted `.tbu` archive. */
  readonly noPassword: boolean;
  /** Destination file or directory path; defaults to the current directory. */
  readonly outputPath?: string | undefined;
  /** `--skip-remote`: skip remote Trash and collaborator fixtures; only export local refusal states. */
  readonly skipRemote: boolean;
}

/** `restore <file.tbu>` and its options. */
export interface LocalRestoreOptions {
  /** The `.tbu` backup archive to restore or inspect. */
  readonly file: string;
  /** `--force`: replace local data without an interactive prompt. */
  readonly force: boolean;
  /** `--inspect`: print archive metadata without touching local storage. */
  readonly inspect: boolean;
}

/** `restore-keepass <file>` and its options. */
export interface KeepassRestoreOptions {
  /** The `.kdbx` file to restore. */
  readonly file: string;
  /** `--name`: the restore folder's name. */
  readonly folderName?: string | undefined;
  /** `--key-file`: the database's key file, if it has one. */
  readonly keyFile?: string | undefined;
}

/** `export-keepass <file.kdbx>` and its options. */
export interface KeepassExportOptions {
  /** The database to write, which must not exist yet. */
  readonly file: string;
  /** `--name`: the folder to export, by its name under the root or its ID. */
  readonly folderName?: string | undefined;
}

/** `restore-matrix-secrets <directory>` and its options. */
export interface MatrixSecretsRestoreOptions {
  /** The matrix-secrets folder, or a project folder inside it. */
  readonly directory: string;
  /** `--name`: the restore folder's name. */
  readonly folderName?: string | undefined;
}

/** `export-matrix-secrets <directory>` and its options. */
export interface MatrixSecretsExportOptions {
  /** The folder to write into, which must be missing or empty. */
  readonly directory: string;
  /** `--name`: the folder to export, by its name under the root or its ID. */
  readonly folderName?: string | undefined;
}

/** `storage <action>`: show where local data is, what is there, or remove it. */
export type StorageAction = "path" | "status" | "clear";

export interface CommandInput {
  /** `--accept-terms`: agree to the legal terms for accounts it creates. */
  readonly acceptTerms?: boolean;
  /** `--api-url`: an API to use in place of the target's. */
  readonly apiUrl?: string | undefined;
  readonly backup?: BackupOptions | undefined;
  readonly context: CliContext;
  /** `--ephemeral`: use no local data, and leave none. */
  readonly ephemeral?: boolean;
  /** Saved identity selector (fingerprint prefix or label). */
  readonly identity?: string | undefined;
  readonly keyFromStdin?: boolean;
  readonly keepass?: KeepassRestoreOptions | undefined;
  readonly keepassExport?: KeepassExportOptions | undefined;
  /** `--label`: optional local label when saving an identity. */
  readonly label?: string | undefined;
  readonly localRestore?: LocalRestoreOptions | undefined;
  /** `logout --all`: remove every saved identity for the target. */
  readonly logoutAll?: boolean;
  readonly matrixSecrets?: MatrixSecretsRestoreOptions | undefined;
  readonly matrixSecretsExport?: MatrixSecretsExportOptions | undefined;
  readonly organizationId: string | undefined;
  /** `seed --roster`: also seed the dataset's groups and their members. */
  readonly roster?: boolean;
  readonly seedSyncRefusals?: SeedSyncRefusalsOptions | undefined;
  /** `storage <action>`: what to do with the target's local data. */
  readonly storageAction?: StorageAction | undefined;
  readonly target: TargetName;
  readonly tracer: Tracer;
}
