import { isStorageFullError } from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import type { AppDiagnostics } from "../../host/AppDiagnostics";

type LogLevel = "error" | "info";
const MAX_LOG_ENTRIES = 1000;

interface LogEntry {
  id: string;
  level: LogLevel;
  timestamp: number;
  message: string;
}

let nextLogId = 0;

interface LogContextValue {
  log: (message: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
}

interface LogActions extends LogContextValue {
  clear: () => void;
}

interface StorageFullAlertState {
  readonly eventId: number;
  readonly visible: boolean;
}

export interface StorageFullAlertValue extends StorageFullAlertState {
  readonly dismiss: () => void;
}

const INITIAL_STORAGE_FULL_ALERT_STATE: StorageFullAlertState = {
  eventId: 0,
  visible: false,
};

const INACTIVE_STORAGE_FULL_ALERT: StorageFullAlertValue = {
  dismiss: () => undefined,
  eventId: 0,
  visible: false,
};

const LogEntriesContext = createContext<ReadonlyArray<LogEntry> | null>(null);
const LogActionsContext = createContext<LogActions | null>(null);
const StorageFullAlertContext = createContext<StorageFullAlertValue | null>(
  null,
);

function formatLogCause(cause: unknown): string {
  return String(cause);
}

function captureErrorDiagnostic(
  diagnostics: AppDiagnostics | undefined,
  message: string | Error,
  cause: unknown,
): void {
  if (!diagnostics) return;
  try {
    // String logs can contain decrypted content. Only actual Error objects
    // reach the adapter, which discards messages and keeps code locations.
    diagnostics.addBreadcrumb({ area: "app", action: "error" });
    const error =
      cause instanceof Error
        ? cause
        : message instanceof Error
          ? message
          : null;
    if (error) {
      diagnostics.captureError(error, { area: "app", source: "log" });
    }
  } catch {
    // Keep local logging usable when remote diagnostics fail.
  }
}

export function LogProvider({
  children,
  diagnostics,
}: PropsWithChildren<{
  diagnostics?: AppDiagnostics | undefined;
}>) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [storageFullState, setStorageFullState] =
    useState<StorageFullAlertState>(INITIAL_STORAGE_FULL_ALERT_STATE);

  const appendEntry = useCallback((level: LogLevel, message: string) => {
    const entry: LogEntry = {
      id: String(nextLogId++),
      level,
      timestamp: Date.now(),
      message,
    };
    setEntries((prev) => {
      const nextEntries = [...prev, entry];
      return nextEntries.length > MAX_LOG_ENTRIES
        ? nextEntries.slice(-MAX_LOG_ENTRIES)
        : nextEntries;
    });
  }, []);

  const log = useCallback(
    (message: string) => {
      appendEntry("info", message);
    },
    [appendEntry],
  );

  const logError = useCallback(
    (message: string | Error, cause?: unknown) => {
      const formattedMessage = String(message);
      const detail = cause === undefined ? "" : `: ${formatLogCause(cause)}`;
      appendEntry("error", `${formattedMessage}${detail}`);
      if (isStorageFullError(cause) || isStorageFullError(message)) {
        setStorageFullState((prev) => ({
          eventId: prev.eventId + 1,
          visible: true,
        }));
      }
      captureErrorDiagnostic(diagnostics, message, cause);
    },
    [appendEntry, diagnostics],
  );

  const dismissStorageFull = useCallback(() => {
    setStorageFullState((prev) =>
      prev.visible ? { eventId: prev.eventId, visible: false } : prev,
    );
  }, []);

  const storageFullAlert = useMemo<StorageFullAlertValue>(
    () => ({
      dismiss: dismissStorageFull,
      eventId: storageFullState.eventId,
      visible: storageFullState.visible,
    }),
    [dismissStorageFull, storageFullState.eventId, storageFullState.visible],
  );

  // Empties the local log only; remote diagnostics keep what they already got.
  const clear = useCallback(() => setEntries([]), []);

  const actions = useMemo(
    () => ({ clear, log, logError }),
    [clear, log, logError],
  );

  return (
    <LogActionsContext.Provider value={actions}>
      <StorageFullAlertContext.Provider value={storageFullAlert}>
        <LogEntriesContext.Provider value={entries}>
          {children}
        </LogEntriesContext.Provider>
      </StorageFullAlertContext.Provider>
    </LogActionsContext.Provider>
  );
}

export function useStorageFullAlert(): StorageFullAlertValue {
  return useContext(StorageFullAlertContext) ?? INACTIVE_STORAGE_FULL_ALERT;
}

export function useLog(): LogContextValue {
  const ctx = useContext(LogActionsContext);
  if (!ctx) {
    throw new Error("useLog must be used within a LogProvider.");
  }
  return ctx;
}

export function useLogEntries(): ReadonlyArray<LogEntry> {
  const entries = useContext(LogEntriesContext);
  if (!entries)
    throw new Error("useLogEntries must be used within a LogProvider.");
  return entries;
}

export function useOptionalLogActions() {
  return useContext(LogActionsContext);
}

/** Empties the local log, as System Monitor's Clear logs does. */
export function useClearLog(): () => void {
  const ctx = useContext(LogActionsContext);
  if (!ctx) {
    throw new Error("useClearLog must be used within a LogProvider.");
  }
  return ctx.clear;
}
