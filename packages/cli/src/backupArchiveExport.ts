import {
  type BackupChunkCipher,
  type BlobStore,
  exportLocalBackupToSink,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import {
  nativeOpenBackupChunk,
  nativeSealBackupChunk,
} from "@tearleads/core/native";
import { writeBackupToFile } from "./backupFileIo";
import type { CommandInput } from "./cliContext";

export const NATIVE_BACKUP_CHUNK_CIPHER: BackupChunkCipher = {
  open: nativeOpenBackupChunk,
  seal: nativeSealBackupChunk,
};

export interface BackupExportRuntime {
  readonly blobStore: BlobStore;
  readonly databaseId: string | null;
  readonly execSql: ExecSql;
  readonly signingFingerprint: string | null;
}

export interface RunBackupExportInput {
  readonly command: CommandInput;
  readonly createdAt: string;
  readonly force: boolean;
  readonly includeBlobs: boolean;
  readonly outputPath: string;
  readonly password: string | undefined;
  readonly runtime: BackupExportRuntime;
}

/**
 * Refuses piped `--key-stdin` when an encrypted archive also needs a password
 * prompt, because piped stdin carries only one secret.
 */
export function assertBackupPasswordStdinCompatible(
  commandName: string,
  input: CommandInput,
  noPassword: boolean,
): void {
  if (input.keyFromStdin && !noPassword && !input.context.stdinIsTerminal) {
    throw new Error(
      `${commandName} --key-stdin reads the recovery key and then the backup password, so it needs a terminal: piped stdin carries only one of them.`,
    );
  }
}

/** Prompts for (and confirms on a terminal) the `.tbu` backup password unless `--no-password` is set. */
export async function resolveBackupPassword(
  input: CommandInput,
  options: { readonly noPassword: boolean },
): Promise<string | undefined> {
  if (options.noPassword) {
    return undefined;
  }
  const password = await input.context.readPassword("Backup password: ");
  if (!password) {
    throw new Error(
      "Enter a backup password, or pass --no-password to export an unencrypted backup.",
    );
  }
  if (input.context.stdinIsTerminal) {
    const confirmation = await input.context.readPassword(
      "Confirm backup password: ",
    );
    if (password !== confirmation) {
      throw new Error("Backup passwords do not match.");
    }
  }
  return password;
}

/** Streams a `.tbu` backup archive from an active SDK or offline SQLite runtime. */
export async function runBackupExport(input: RunBackupExportInput) {
  return input.command.tracer.span("export .tbu archive", () =>
    writeBackupToFile(input.outputPath, { force: input.force }, (sink) =>
      exportLocalBackupToSink({
        blobStore: input.runtime.blobStore,
        chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
        createdAt: input.createdAt,
        databaseId: input.runtime.databaseId,
        execSql: input.runtime.execSql,
        includeBlobs: input.includeBlobs,
        onProgress: (progress) => {
          if (progress.item) {
            input.command.tracer.event(
              `backup ${progress.phase} ${progress.current}/${progress.total}`,
            );
          }
        },
        password: input.password,
        signingFingerprint: input.runtime.signingFingerprint,
        sink,
        userAgent: "tearleads-cli",
      }),
    ),
  );
}
