import {
  type BackupSummary,
  createBackupFileName,
  exportLocalBackupToSink,
} from "@tearleads/client-sdk";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "app/continuity";
import {
  formatBackupSummaryLine,
  resolveBackupOutputPath,
  writeBackupToFile,
} from "../backupFileIo";
import type { BackupOptions, CommandInput } from "../cliContext";
import { withOfflineStoreSession } from "../offlineSession";
import { printable } from "../printable";
import { deriveSigningFingerprint } from "../signingFingerprint";
import { syncAccountForBackup } from "../syncAccountForBackup";
import {
  apiBaseUrl,
  commandStore,
  requireCredential,
  withCredential,
} from "./account";

interface BackupExportRuntime {
  readonly blobStore: Parameters<
    typeof exportLocalBackupToSink
  >[0]["blobStore"];
  readonly databaseId: string | null;
  readonly execSql: Parameters<typeof exportLocalBackupToSink>[0]["execSql"];
  readonly signingFingerprint: string | null;
}

async function resolveBackupPassword(
  input: CommandInput,
  options: BackupOptions,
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

interface RunBackupExportInput {
  readonly command: CommandInput;
  readonly createdAt: string;
  readonly force: boolean;
  readonly includeBlobs: boolean;
  readonly outputPath: string;
  readonly password: string | undefined;
  readonly runtime: BackupExportRuntime;
}

interface ExecuteBackupInput {
  readonly command: CommandInput;
  readonly createdAt: string;
  readonly credential: Awaited<ReturnType<typeof requireCredential>>;
  readonly force: boolean;
  readonly includeBlobs: boolean;
  readonly offline: boolean;
  readonly outputPath: string;
  readonly password: string | undefined;
}

function reportBackupExport(
  input: CommandInput,
  result: {
    readonly encrypted: boolean;
    readonly includeBlobs: boolean;
    readonly offline: boolean;
    readonly outputPath: string;
    readonly skippedPausedOrganizationIds: readonly string[];
    readonly summary: BackupSummary;
  },
): void {
  const mode = result.encrypted ? "encrypted" : "unencrypted";
  const sourceLabel = result.offline
    ? "local store (offline)"
    : "synced account";
  if (!result.encrypted) {
    input.context.stderr(
      "Warning: this backup archive is not encrypted (--no-password).",
    );
  }
  if (result.offline && result.summary.rowCount === 0) {
    input.context.stderr(
      "Warning: local store had 0 rows; wrote an empty backup archive.",
    );
  }
  input.context.stdout(
    printable(
      `Backup saved to ${result.outputPath} (${mode}, ${sourceLabel}).`,
    ),
  );
  input.context.stdout(formatBackupSummaryLine(result.summary));
  if (result.skippedPausedOrganizationIds.length > 0) {
    input.context.stdout(
      printable(
        `Skipped paused organization(s): ${result.skippedPausedOrganizationIds.join(", ")}.`,
      ),
    );
  }
  if (result.summary.missingBlobCount > 0) {
    input.context.stdout(
      result.includeBlobs
        ? "Some referenced attachments were not available locally and were recorded as missing."
        : "Attachment bytes were omitted (--no-blobs).",
    );
  }
}

async function runBackupExport(input: RunBackupExportInput) {
  return input.command.tracer.span("export .tbu archive", () =>
    writeBackupToFile(input.outputPath, { force: input.force }, (sink) =>
      exportLocalBackupToSink({
        blobStore: input.runtime.blobStore,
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

async function executeBackup(input: ExecuteBackupInput) {
  const {
    command,
    createdAt,
    credential,
    force,
    includeBlobs,
    outputPath,
    password,
  } = input;
  if (input.offline) {
    const store = commandStore(command);
    if (!store) {
      throw new Error(
        "backup --offline requires a local data directory. Set TEARLEADS_DATA_DIR or omit --offline.",
      );
    }
    return withOfflineStoreSession(
      {
        apiBaseUrl: apiBaseUrl(command),
        expectedSigningFingerprint:
          credential.kind === "saved"
            ? credential.identity.signingFingerprint
            : undefined,
        recoveryKey: credential.recoveryKey,
        store,
        tracer: command.tracer,
      },
      (offline) =>
        runBackupExport({
          command,
          createdAt,
          force,
          includeBlobs,
          outputPath,
          password,
          runtime: offline,
        }).then((result) => {
          const skippedPausedOrganizationIds: readonly string[] = [];
          return { ...result, skippedPausedOrganizationIds };
        }),
    );
  }

  return withCredential(
    command,
    credential,
    async (session) => {
      const syncSummary = await syncAccountForBackup({
        includeBlobs,
        organizationId: command.organizationId,
        session,
      });
      const result = await runBackupExport({
        command,
        createdAt,
        force,
        includeBlobs,
        outputPath,
        password,
        runtime: {
          blobStore: session.sdk.blobs.store,
          databaseId: session.sdk.database.id,
          execSql: session.sdk.database.requireExecSql("Local backup"),
          signingFingerprint: session.sdk.identity.signingFingerprint,
        },
      });
      return {
        ...result,
        skippedPausedOrganizationIds: syncSummary.skippedPausedOrganizationIds,
      };
    },
    {
      automaticSessionRenewal: false,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    },
  );
}

export async function backup(input: CommandInput): Promise<void> {
  const options: BackupOptions = input.backup ?? {
    force: false,
    noBlobs: false,
    noPassword: false,
    offline: false,
  };
  const includeBlobs = !options.noBlobs;

  if (
    input.keyFromStdin &&
    !options.noPassword &&
    !input.context.stdinIsTerminal
  ) {
    throw new Error(
      "backup --key-stdin reads the recovery key and then the backup password, so it needs a terminal: piped stdin carries only one of them.",
    );
  }

  const credential = await requireCredential(input);
  const signingFingerprint =
    credential.kind === "saved"
      ? credential.identity.signingFingerprint
      : await deriveSigningFingerprint(credential.recoveryKey);
  const createdAt = new Date().toISOString();
  const defaultFileName = createBackupFileName({
    createdAt,
    source: {
      databaseId: null,
      signingFingerprint,
      userAgent: "tearleads-cli",
    },
  });
  const outputPath = await resolveBackupOutputPath({
    defaultFileName,
    force: options.force,
    outputPath: options.outputPath,
  });
  const password = await resolveBackupPassword(input, options);
  const exported = await executeBackup({
    command: input,
    createdAt,
    credential,
    force: options.force,
    includeBlobs,
    offline: options.offline,
    outputPath,
    password,
  });

  reportBackupExport(input, {
    encrypted: password !== undefined,
    includeBlobs,
    offline: options.offline,
    outputPath,
    skippedPausedOrganizationIds: exported.skippedPausedOrganizationIds,
    summary: exported.summary,
  });
}
