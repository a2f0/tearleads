import {
  BACKUP_MIME_TYPE,
  BackupRestoreConflictError,
  createBlobByteSource,
  type FileSaver,
  isStorageFullError,
} from "@tearleads/client-sdk";
import { type ChangeEvent, useCallback, useRef, useState } from "react";
import { useCryptoSession } from "../../providers/crypto/CryptoSessionProvider";
import { clearRestoredLocalCaches } from "../../providers/db/clearRestoredLocalCaches";
import {
  type BackupByteSource,
  type BackupProgress,
  type BackupSummary,
  backupFileRequiresPassword,
  useLocalBackupOperations,
} from "../../providers/db/useLocalBackupOperations";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { formatStorageFullRecoveryMessage } from "../../utils/storageFullRecovery";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { restoreFailureMessage } from "./restoreFailureMessage";
import { reloadAfterRestore } from "./restoreReload";

type BackupRestoreBusyState = "export" | "restore" | null;
type ExportLocalBackupToFile = ReturnType<
  typeof useLocalBackupOperations
>["exportLocalBackupToFile"];
type RestoreLocalBackup = ReturnType<
  typeof useLocalBackupOperations
>["restoreLocalBackup"];
type BackupRestoreState = ReturnType<typeof useBackupRestoreState>;

function formatSummary(summary: BackupSummary): string {
  const missingBlobText =
    summary.missingBlobCount > 0
      ? `, ${summary.missingBlobCount} missing files`
      : "";

  return `${summary.rowCount} rows, ${summary.blobCount} blobs${missingBlobText}`;
}

function validateExportPassword(
  backupWithoutPassword: boolean,
  backupPassword: string,
  confirmBackupPassword: string,
): string | null {
  if (backupWithoutPassword) return null;
  if (!backupPassword) return "Enter a backup password.";
  if (backupPassword !== confirmBackupPassword) {
    return "Backup passwords do not match.";
  }
  return null;
}

function useExportBackupAction({
  backupPassword,
  backupWithoutPassword,
  confirmBackupPassword,
  exportLocalBackupToFile,
  fileSaver,
  log,
  logError,
  state,
}: {
  readonly backupPassword: string;
  readonly backupWithoutPassword: boolean;
  readonly confirmBackupPassword: string;
  readonly exportLocalBackupToFile: ExportLocalBackupToFile;
  readonly fileSaver: FileSaver;
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly state: BackupRestoreState;
}) {
  const {
    resetOperationState,
    setBackupPassword,
    setBusy,
    setConfirmBackupPassword,
    setError,
    setLastSummary,
    setProgress,
    setStatus,
  } = state;

  return useCallback(async () => {
    resetOperationState();
    const validationError = validateExportPassword(
      backupWithoutPassword,
      backupPassword,
      confirmBackupPassword,
    );
    if (validationError) {
      setError(validationError);
      return;
    }

    setBusy("export");
    try {
      const result = await exportLocalBackupToFile({
        fileSaver,
        mimeType: BACKUP_MIME_TYPE,
        onProgress: setProgress,
        password: backupWithoutPassword ? undefined : backupPassword,
      });
      if (result.cancelled) {
        return;
      }
      setBackupPassword("");
      setConfirmBackupPassword("");
      setLastSummary(result.summary);
      setStatus(`Backup exported: ${formatSummary(result.summary)}.`);
      log("Local backup exported");
    } catch (operationError: unknown) {
      logError("Failed to export local backup", operationError);
      setError(
        isStorageFullError(operationError)
          ? formatStorageFullRecoveryMessage("Export failed")
          : unknownErrorMessage(operationError),
      );
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }, [
    backupPassword,
    backupWithoutPassword,
    confirmBackupPassword,
    exportLocalBackupToFile,
    fileSaver,
    log,
    logError,
    resetOperationState,
    setBackupPassword,
    setBusy,
    setConfirmBackupPassword,
    setError,
    setLastSummary,
    setProgress,
    setStatus,
  ]);
}

function logRestoreFailure(
  logError: (message: string | Error, cause?: unknown) => void,
  operationError: unknown,
): void {
  logError("Failed to restore local backup", operationError);
  if (!(operationError instanceof BackupRestoreConflictError)) return;
  for (const failure of operationError.ledgerFailures) {
    logError("Security incident ledger rejected the conflict", failure);
  }
  for (const failure of operationError.rollbackFailures) {
    logError("Restored attachment blob could not be rolled back", failure);
  }
}

function useRestoreBackupAction({
  log,
  logError,
  restorePassword,
  restoreLocalBackup,
  state,
}: {
  readonly log: (message: string) => void;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly restorePassword: string;
  readonly restoreLocalBackup: RestoreLocalBackup;
  readonly state: BackupRestoreState;
}) {
  const {
    resetOperationState,
    restoreFileInputRef,
    restoreRequiresPassword,
    selectedRestoreSource,
    setBusy,
    setError,
    setLastSummary,
    setProgress,
    setRestored,
    setRestorePassword,
    setRestoreRequiresPassword,
    setSelectedRestoreFileName,
    setSelectedRestoreSource,
    setStatus,
  } = state;

  return useCallback(async () => {
    resetOperationState();
    if (!selectedRestoreSource) {
      setError("Choose a backup file.");
      return;
    }
    if (restoreRequiresPassword && !restorePassword) {
      setError("Enter the restore password.");
      return;
    }

    setBusy("restore");
    try {
      const { summary, ...notes } = await restoreLocalBackup({
        onProgress: setProgress,
        password: restoreRequiresPassword ? restorePassword : undefined,
        source: selectedRestoreSource,
      });
      setLastSummary(summary);
      setRestorePassword("");
      setRestoreRequiresPassword(true);
      setSelectedRestoreFileName(null);
      setSelectedRestoreSource(null);
      setRestored(notes);
      setStatus(`Backup restored: ${formatSummary(summary)}.`);
      log("Local backup restored");
    } catch (operationError: unknown) {
      logRestoreFailure(logError, operationError);
      setError(restoreFailureMessage(operationError));
    } finally {
      setBusy(null);
      setProgress(null);
      if (restoreFileInputRef.current) {
        restoreFileInputRef.current.value = "";
      }
    }
  }, [
    log,
    logError,
    resetOperationState,
    restoreFileInputRef,
    restoreLocalBackup,
    restorePassword,
    restoreRequiresPassword,
    selectedRestoreSource,
    setBusy,
    setError,
    setLastSummary,
    setProgress,
    setRestored,
    setRestorePassword,
    setRestoreRequiresPassword,
    setSelectedRestoreFileName,
    setSelectedRestoreSource,
    setStatus,
  ]);
}

function useRestoreFileSelection({
  logError,
  state,
}: {
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly state: BackupRestoreState;
}) {
  const {
    resetOperationState,
    setError,
    setRestoreRequiresPassword,
    setSelectedRestoreFileName,
    setSelectedRestoreSource,
  } = state;
  // Token of the most recent selection, so a slow header read from a
  // superseded selection can't clobber the source of the file currently shown.
  const selectionTokenRef = useRef(0);

  return useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      resetOperationState();
      selectionTokenRef.current += 1;
      const selectionToken = selectionTokenRef.current;
      const fileInput = event.currentTarget;
      const file = fileInput.files?.[0];
      setSelectedRestoreSource(null);
      setRestoreRequiresPassword(true);
      if (!file) {
        setSelectedRestoreFileName(null);
        return;
      }

      setSelectedRestoreFileName(file.name);
      const source = createBlobByteSource(file);
      void backupFileRequiresPassword(source)
        .then((requiresPassword) => {
          if (selectionTokenRef.current === selectionToken) {
            setRestoreRequiresPassword(requiresPassword);
            setSelectedRestoreSource(source);
          }
        })
        .catch((fileError: unknown) => {
          if (selectionTokenRef.current !== selectionToken) {
            return;
          }
          logError("Failed to load local backup file", fileError);
          fileInput.value = "";
          setSelectedRestoreFileName(null);
          setSelectedRestoreSource(null);
          setError(unknownErrorMessage(fileError));
        });
    },
    [
      logError,
      resetOperationState,
      setError,
      setRestoreRequiresPassword,
      setSelectedRestoreFileName,
      setSelectedRestoreSource,
    ],
  );
}

function useBackupRestoreState() {
  const restoreFileInputRef = useRef<HTMLInputElement>(null);
  const [backupPassword, setBackupPassword] = useState("");
  const [backupWithoutPassword, setBackupWithoutPassword] = useState(false);
  const [confirmBackupPassword, setConfirmBackupPassword] = useState("");
  const [restorePassword, setRestorePassword] = useState("");
  const [restoreRequiresPassword, setRestoreRequiresPassword] = useState(true);
  const [selectedRestoreFileName, setSelectedRestoreFileName] = useState<
    string | null
  >(null);
  const [selectedRestoreSource, setSelectedRestoreSource] =
    useState<BackupByteSource | null>(null);
  const [busy, setBusy] = useState<BackupRestoreBusyState>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [lastSummary, setLastSummary] = useState<BackupSummary | null>(null);
  // Set by a successful restore, until the next operation or file.
  const [restored, setRestored] = useState<{
    readonly droppedFileCount: number;
    readonly droppedMoveCount: number;
    readonly foldersAreHidden: boolean;
  } | null>(null);

  const resetOperationState = useCallback(() => {
    setError(null);
    setStatus(null);
    setProgress(null);
    setRestored(null);
  }, []);

  return {
    backupPassword,
    backupWithoutPassword,
    busy,
    confirmBackupPassword,
    error,
    lastSummary,
    progress,
    resetOperationState,
    restored,
    restoreFileInputRef,
    restorePassword,
    restoreRequiresPassword,
    selectedRestoreFileName,
    selectedRestoreSource,
    setBackupPassword,
    setBackupWithoutPassword,
    setBusy,
    setConfirmBackupPassword,
    setError,
    setLastSummary,
    setProgress,
    setRestored,
    setRestorePassword,
    setRestoreRequiresPassword,
    setSelectedRestoreFileName,
    setSelectedRestoreSource,
    setStatus,
    status,
  };
}

export function useBackupRestore() {
  const { prepareForRestoreReload } = useCryptoSession();
  const fileSaver = useFileSaver();
  const { log, logError } = useLog();
  const { exportLocalBackupToFile, restoreLocalBackup } =
    useLocalBackupOperations();
  const state = useBackupRestoreState();
  const handleExportBackup = useExportBackupAction({
    backupPassword: state.backupPassword,
    backupWithoutPassword: state.backupWithoutPassword,
    confirmBackupPassword: state.confirmBackupPassword,
    exportLocalBackupToFile,
    fileSaver,
    log,
    logError,
    state,
  });
  const handleRestoreBackup = useRestoreBackupAction({
    log,
    logError,
    restorePassword: state.restorePassword,
    restoreLocalBackup,
    state,
  });
  const handleRestoreFileChange = useRestoreFileSelection({ logError, state });

  const handleChooseRestoreFile = useCallback(() => {
    state.restoreFileInputRef.current?.click();
  }, [state.restoreFileInputRef]);

  // Shown only after a successful restore (BackupRestore.tsx gates it on
  // restored). Clear the stale pre-restore caches before reloading so the
  // reopened app re-derives the root container + read models from the restored
  // database instead of re-bootstrapping an empty root.
  const handleReload = useCallback(() => {
    void reloadAfterRestore({
      clearCaches: clearRestoredLocalCaches,
      logError,
      prepare: prepareForRestoreReload,
      reload: () => window.location.reload(),
    });
  }, [logError, prepareForRestoreReload]);

  return {
    backupPassword: state.backupPassword,
    backupWithoutPassword: state.backupWithoutPassword,
    busy: state.busy,
    confirmBackupPassword: state.confirmBackupPassword,
    error: state.error,
    handleChooseRestoreFile,
    handleExportBackup,
    handleReload,
    handleRestoreBackup,
    handleRestoreFileChange,
    lastSummary: state.lastSummary,
    progress: state.progress,
    restored: state.restored,
    restoreFileInputRef: state.restoreFileInputRef,
    restorePassword: state.restorePassword,
    restoreRequiresPassword: state.restoreRequiresPassword,
    selectedRestoreFileName: state.selectedRestoreFileName,
    setBackupPassword: state.setBackupPassword,
    setBackupWithoutPassword: state.setBackupWithoutPassword,
    setConfirmBackupPassword: state.setConfirmBackupPassword,
    setRestorePassword: state.setRestorePassword,
    status: state.status,
  };
}
