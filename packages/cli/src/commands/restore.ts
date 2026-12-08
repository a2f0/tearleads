import {
  BackupRestoreConflictError,
  inspectBackupManifest,
  readBackupFileHeader,
  restoreLocalBackupFromSource,
} from "@tearleads/client-sdk";
import { NATIVE_BACKUP_CHUNK_CIPHER } from "../backupArchiveExport";
import {
  formatBackupByteCount,
  formatBackupSummaryLine,
  openBackupFileSource,
} from "../backupFileIo";
import type { CommandInput, LocalRestoreOptions } from "../cliContext";
import { withOfflineStoreSession } from "../offlineSession";
import { printable } from "../printable";
import { apiBaseUrl, commandStore, requireCredential } from "./account";

export function formatConflictError(error: BackupRestoreConflictError): Error {
  const recordingText =
    error.recording === "recorded"
      ? "The conflict was recorded as a security incident and the local database was left unchanged."
      : error.recording === "buffered"
        ? "The conflict is buffered for security-incident recording and the local database was left unchanged."
        : "The conflict could not be recorded as a security incident and the local database was left unchanged.";
  const rollbackText =
    error.rollbackFailures.length > 0
      ? ` ${error.rollbackFailures.length} restored attachment blob(s) could not be rolled back.`
      : "";
  return new Error(
    `Restore refused: ${error.message} ${recordingText}${rollbackText}`,
    { cause: error },
  );
}

async function confirmRestoreOverwrite(input: {
  readonly backupSigningFingerprint: string | null;
  readonly encrypted: boolean;
  readonly force: boolean;
  readonly input: CommandInput;
  readonly signingFingerprint: string;
}): Promise<void> {
  const { context, target } = input.input;
  const mismatch =
    input.backupSigningFingerprint !== null &&
    input.backupSigningFingerprint !== input.signingFingerprint;
  if (mismatch && !input.force) {
    throw new Error(
      `Backup belongs to identity ${input.backupSigningFingerprint.slice(0, 12)}, not ${input.signingFingerprint.slice(0, 12)}. Pass --force to restore it into this identity's local store anyway.`,
    );
  }
  if (mismatch && input.force) {
    context.stderr(
      printable(
        `Warning: restoring backup from identity ${input.backupSigningFingerprint.slice(0, 12)} into ${input.signingFingerprint.slice(0, 12)} (--force).`,
      ),
    );
  }
  if (input.force) {
    return;
  }
  if (!context.stdinIsTerminal || !context.readLine) {
    throw new Error(
      "Refusing to replace local data without terminal confirmation. Pass --force to confirm.",
    );
  }
  context.stderr(
    `This will replace the local database for ${target} identity ${input.signingFingerprint.slice(0, 12)}.`,
  );
  if (input.backupSigningFingerprint === null) {
    context.stderr(
      "Warning: this backup does not record a source identity fingerprint.",
    );
  }
  if (!input.encrypted) {
    context.stderr(
      "Warning: this backup is not encrypted. Anyone with the file could read or modify its contents.",
    );
  }
  const answer = await context.readLine(
    "Type yes to replace this identity's local data: ",
  );
  if (answer?.trim().toLowerCase() !== "yes") {
    throw new Error("Restore cancelled.");
  }
}

function requireRestoreOptions(input: CommandInput): LocalRestoreOptions {
  if (!input.localRestore) {
    throw new Error("restore needs a .tbu backup file.");
  }
  return input.localRestore;
}

async function readRestorePassword(
  input: CommandInput,
  encrypted: boolean,
): Promise<string | undefined> {
  if (!encrypted) return undefined;
  const password = await input.context.readPassword("Backup password: ");
  if (!password) {
    throw new Error("Enter the restore password.");
  }
  return password;
}

async function inspectBackupArchive(input: {
  readonly command: CommandInput;
  readonly header: Awaited<ReturnType<typeof readBackupFileHeader>>;
  readonly opened: Awaited<ReturnType<typeof openBackupFileSource>>;
}): Promise<void> {
  const { command, header, opened } = input;
  const password = await readRestorePassword(command, header.encrypted);
  const { manifest } = await command.tracer.span(
    "inspect backup manifest",
    () =>
      inspectBackupManifest({
        chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
        password,
        source: opened.source,
      }),
  );
  command.context.stdout(printable(`file          ${opened.path}`));
  command.context.stdout(`format        .tbu v${header.version}`);
  command.context.stdout(
    header.encrypted
      ? `encryption    AES-256-GCM (PBKDF2-HMAC-SHA-256, ${header.kdfIterations} rounds)`
      : "encryption    none (unencrypted)",
  );
  command.context.stdout(printable(`created       ${manifest.createdAt}`));
  command.context.stdout(
    printable(
      `identity      ${manifest.source.signingFingerprint ?? "(none)"}`,
    ),
  );
  command.context.stdout(
    `contents      ${manifest.summary.tableCount} tables, ${manifest.summary.rowCount} rows, ${manifest.summary.blobCount} files (${formatBackupByteCount(manifest.summary.blobBytes)}), ${manifest.summary.missingBlobCount} missing files`,
  );
}

async function applyBackupArchive(input: {
  readonly command: CommandInput;
  readonly encrypted: boolean;
  readonly force: boolean;
  readonly opened: Awaited<ReturnType<typeof openBackupFileSource>>;
}): Promise<void> {
  const { command, encrypted, force, opened } = input;
  const store = commandStore(command);
  if (!store) {
    throw new Error(
      "restore requires a local data directory. Set TEARLEADS_DATA_DIR.",
    );
  }
  const credential = await requireCredential(command);
  if (credential.kind !== "saved") {
    throw new Error("restore requires a saved identity.");
  }
  const { signingFingerprint } = credential.identity;
  const password = await readRestorePassword(command, encrypted);
  const { manifest } = await command.tracer.span("check backup manifest", () =>
    inspectBackupManifest({
      chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
      password,
      source: opened.source,
    }),
  );
  await confirmRestoreOverwrite({
    backupSigningFingerprint: manifest.source.signingFingerprint,
    encrypted,
    force,
    input: command,
    signingFingerprint,
  });

  const result = await withOfflineStoreSession(
    {
      apiBaseUrl: apiBaseUrl(command),
      expectedSigningFingerprint: signingFingerprint,
      recoveryKey: credential.recoveryKey,
      store,
      tracer: command.tracer,
    },
    async (offline) => {
      try {
        return await command.tracer.span("restore .tbu archive", () =>
          restoreLocalBackupFromSource({
            blobStore: offline.blobStore,
            chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
            execSql: offline.execSql,
            password,
            securityIncidents: offline.sdk.securityIncidents,
            source: opened.source,
          }),
        );
      } catch (error) {
        if (error instanceof BackupRestoreConflictError) {
          throw formatConflictError(error);
        }
        throw error;
      }
    },
  );

  command.context.stdout(
    printable(
      `Restored backup ${opened.path} into ${command.target} local store.`,
    ),
  );
  command.context.stdout(formatBackupSummaryLine(result.summary));
}

export async function restore(input: CommandInput): Promise<void> {
  const options = requireRestoreOptions(input);
  const opened = await openBackupFileSource(options.file);
  try {
    const header = await input.tracer.span("read backup header", () =>
      readBackupFileHeader(opened.source),
    );
    if (options.inspect) {
      await inspectBackupArchive({ command: input, header, opened });
      return;
    }
    await applyBackupArchive({
      command: input,
      encrypted: header.encrypted,
      force: options.force,
      opened,
    });
  } finally {
    await opened.close();
  }
}
