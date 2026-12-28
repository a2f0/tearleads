import {
  BACKUP_MIME_TYPE,
  type BackupSummary,
  type EngineClient,
  type FileSaver,
  type SaveFileStreamOutcome,
  saveFileStreamToSaver,
} from "@tearleads/client-sdk";
import {
  abortBackupSessionBestEffort,
  beginBackupExportSession,
  type EngineStreamingExportInput,
  iterateBackupExportChunks,
} from "./engineBackupStreaming";

export interface EngineStreamingExportToFileInput
  extends EngineStreamingExportInput {
  readonly fileSaver: FileSaver;
  readonly mimeType?: string | null | undefined;
  readonly onCleanupError?: ((error: unknown) => void) | undefined;
}

export type EngineStreamingExportToFileResult =
  | { readonly cancelled: true; readonly fileName: string }
  | {
      readonly cancelled: false;
      readonly fileName: string;
      readonly summary: BackupSummary;
    };

async function finishBackupExportBestEffort(
  client: EngineClient,
  sessionId: string,
  onCleanupError?: ((error: unknown) => void) | undefined,
): Promise<void> {
  try {
    const finishPayload = await client.dispatch({
      method: "finishBackupExport",
      sessionId,
    });
    if (finishPayload.kind !== "backupExportFinished") {
      throw new Error(
        `Unexpected Rust engine finishBackupExport response kind: ${finishPayload.kind}`,
      );
    }
  } catch (finishError: unknown) {
    onCleanupError?.(finishError);
    await abortBackupSessionBestEffort(client, sessionId);
  }
}

function createSuggestedBackupFileName(signingFingerprint: string): string {
  const timestamp = new Date()
    .toISOString()
    .replaceAll(":", "")
    .replaceAll(".", "")
    .replaceAll("T", "-")
    .replaceAll("Z", "");
  const shortFp = signingFingerprint.slice(0, 12);
  return `tearleads-local-backup-${shortFp ? `${shortFp}-` : ""}${timestamp}.tbu`;
}

/**
 * Streams a `.tbu` v19 local backup from `EngineClient` straight into
 * `input.fileSaver` chunk by chunk without allocating a single contiguous
 * `Uint8Array(totalBytes)` in JS memory when `fileSaver.saveFileStream` is
 * implemented. Acquires the platform destination before running
 * `beginBackupExport` so user-gesture-gated pickers (`showSaveFilePicker`)
 * keep transient user activation and cancellation skips staging altogether.
 */
export async function exportLocalBackupToFileSaver(
  client: EngineClient,
  input: EngineStreamingExportToFileInput,
): Promise<EngineStreamingExportToFileResult> {
  const suggestedFileName = createSuggestedBackupFileName(
    input.signingFingerprint,
  );
  const state: {
    fileName: string;
    sessionId: string | null;
    streamCompleted: boolean;
    summary: BackupSummary | null;
  } = {
    fileName: suggestedFileName,
    sessionId: null,
    streamCompleted: false,
    summary: null,
  };

  const chunks = (async function* (): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    const { begin, encrypted, summary } = await beginBackupExportSession(
      client,
      input,
    );
    state.sessionId = begin.sessionId;
    state.fileName = begin.fileName;
    state.summary = summary;
    for await (const chunk of iterateBackupExportChunks({
      chunkCount: begin.chunkCount,
      client,
      encrypted,
      onProgress: input.onProgress,
      sessionId: begin.sessionId,
      totalBytes: begin.totalBytes,
    })) {
      yield chunk;
    }
    state.streamCompleted = true;
  })();

  let outcome: SaveFileStreamOutcome;
  try {
    outcome = await saveFileStreamToSaver(input.fileSaver, {
      chunks,
      fileName: suggestedFileName,
      mimeType: input.mimeType ?? BACKUP_MIME_TYPE,
    });
  } catch (error: unknown) {
    if (state.sessionId !== null) {
      await abortBackupSessionBestEffort(client, state.sessionId);
    }
    throw error;
  }

  if (
    outcome === "cancelled" ||
    !state.streamCompleted ||
    state.summary === null ||
    state.sessionId === null
  ) {
    if (state.sessionId !== null) {
      await abortBackupSessionBestEffort(client, state.sessionId);
    }
    return { cancelled: true, fileName: state.fileName };
  }

  // Archive bytes are already saved to disk; finishBackupExport only cleans up
  // staged chunks, so a cleanup failure must not fail the completed export.
  await finishBackupExportBestEffort(
    client,
    state.sessionId,
    input.onCleanupError,
  );
  return {
    cancelled: false,
    fileName: state.fileName,
    summary: state.summary,
  };
}
