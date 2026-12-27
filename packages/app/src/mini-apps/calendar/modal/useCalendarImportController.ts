import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  type ParsedIcsCalendar,
  parseIcsCalendar,
} from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import {
  type CalendarSourceRow,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { readIcsFileText } from "../../../document-types/calendar/calendarIcsExport";
import type { CalendarEventBatchResult } from "../../../document-types/calendar/useCalendarDocument";
import { useLog } from "../../../providers/logging/LogProvider";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import type {
  CalendarModalEvent,
  CalendarWritableModalPhase,
} from "../model/calendarModalMachine";
import { useCreateCalendarFolderSelection } from "./CalendarCreateFolderSelect";
import { defaultWritableCalendarId } from "./CalendarEventTargetSelect";
import type {
  IcsFileState,
  ImportDestinationMode,
} from "./CalendarImportFormParts";

export interface CalendarImportWriter {
  readonly addEvents: (
    drafts: ReadonlyArray<CalendarEventDraft>,
  ) => Promise<CalendarEventBatchResult>;
  readonly canWrite: boolean;
  readonly ready: boolean;
  readonly saveCalendarMetadata: (
    patch: Record<string, string>,
  ) => Promise<void>;
}

export interface CalendarImportModalProps {
  readonly defaultFolderId: string | null;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly nextModalOpId: () => number;
  readonly onRevealCalendar: (localId: string) => void;
  readonly phase: CalendarWritableModalPhase;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}

export interface ImportRetryState {
  readonly createdNewCalendar: boolean;
  readonly failedDrafts: ReadonlyArray<CalendarEventDraft>;
  readonly importedSoFar: number;
  readonly targetKeyId: string;
}

interface ProviderTarget {
  readonly containerId: string;
  readonly documentId: string | null;
  readonly keyId: string;
  readonly localId: string;
}

function resolveEffectiveMode(
  mode: ImportDestinationMode,
  canUseExisting: boolean,
  canCreateNew: boolean,
): ImportDestinationMode {
  if (mode === "existing" && !canUseExisting && canCreateNew) return "new";
  if (mode === "new" && !canCreateNew && canUseExisting) return "existing";
  return mode;
}

function resolveProviderTarget(
  effectiveMode: ImportDestinationMode,
  existingTarget: CalendarSourceRow | null,
  selectedFolderId: string | null,
  newLocalId: string | null,
): ProviderTarget | null {
  if (effectiveMode === "existing") {
    return existingTarget
      ? {
          containerId: existingTarget.containerId,
          documentId: existingTarget.documentId,
          keyId: `existing:${existingTarget.localId}`,
          localId: existingTarget.localId,
        }
      : null;
  }
  return selectedFolderId && newLocalId
    ? {
        containerId: selectedFolderId,
        documentId: null,
        keyId: `new:${newLocalId}`,
        localId: newLocalId,
      }
    : null;
}

function suggestCalendarName(fileName: string, rawText: string): string {
  const preview = parseIcsCalendar(rawText);
  return (
    preview.calendarName ||
    fileName.replace(/\.ics$/iu, "").trim() ||
    "Imported Calendar"
  );
}

function formatPartialFailureMessage(
  importedTotal: number,
  failedCount: number,
): string {
  const failedLabel = failedCount === 1 ? "1 event" : `${failedCount} events`;
  if (importedTotal === 0) {
    return `Could not import ${failedLabel}. Click Retry to try again.`;
  }
  const importedLabel =
    importedTotal === 1 ? "1 event" : `${importedTotal} events`;
  return `Imported ${importedLabel}, but ${failedLabel} failed. Click Retry to import the remaining ${failedLabel}.`;
}

async function runImportAttempt(params: {
  readonly effectiveMode: ImportDestinationMode;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly newCalendarName: string;
  readonly onRevealCalendar: (localId: string) => void;
  readonly parsedIcs: ParsedIcsCalendar;
  readonly retryState: ImportRetryState | null;
  readonly target: ProviderTarget;
  readonly writer: CalendarImportWriter;
}): Promise<
  | { readonly ok: true }
  | {
      readonly message: string;
      readonly nextRetry: ImportRetryState;
      readonly ok: false;
    }
> {
  const activeRetry =
    params.retryState?.targetKeyId === params.target.keyId
      ? params.retryState
      : null;
  let createdNewCalendar = activeRetry?.createdNewCalendar ?? false;
  if (params.effectiveMode === "new" && !createdNewCalendar) {
    await params.writer.saveCalendarMetadata({
      calendarName: params.newCalendarName.trim(),
      color: "blue",
      description: params.parsedIcs.description,
      timeZone: params.parsedIcs.timeZone,
    });
    createdNewCalendar = true;
  }
  const draftsToWrite = activeRetry?.failedDrafts ?? params.parsedIcs.events;
  const { failedDrafts, imported } =
    await params.writer.addEvents(draftsToWrite);
  const importedSoFar = (activeRetry?.importedSoFar ?? 0) + imported;

  if (
    imported > 0 &&
    params.effectiveMode === "existing" &&
    params.hiddenCalendarSet.has(params.target.localId)
  ) {
    params.onRevealCalendar(params.target.localId);
  }
  if (failedDrafts.length > 0) {
    return {
      message: formatPartialFailureMessage(importedSoFar, failedDrafts.length),
      nextRetry: {
        createdNewCalendar,
        failedDrafts,
        importedSoFar,
        targetKeyId: params.target.keyId,
      },
      ok: false,
    };
  }
  return { ok: true };
}

export async function performCalendarImport(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly effectiveMode: ImportDestinationMode;
  readonly hiddenCalendarSet: ReadonlySet<string>;
  readonly logError: (message: string, error: unknown) => void;
  readonly mountedRef: RefObject<boolean>;
  readonly newCalendarName: string;
  readonly nextModalOpId: () => number;
  readonly onRevealCalendar: (localId: string) => void;
  readonly parsedIcs: ParsedIcsCalendar;
  readonly retryState: ImportRetryState | null;
  readonly setRetryState: (next: ImportRetryState | null) => void;
  readonly setSubmitError: (message: string | null) => void;
  readonly target: ProviderTarget;
  readonly writer: CalendarImportWriter;
}): Promise<void> {
  const opId = params.nextModalOpId();
  params.dispatchModal({ opId, type: "begin-save" });
  params.setSubmitError(null);
  try {
    const outcome = await runImportAttempt(params);
    if (outcome.ok) {
      if (params.mountedRef.current) params.setRetryState(null);
      params.dispatchModal({ opId, type: "save-succeeded" });
      return;
    }
    params.dispatchModal({ opId, type: "save-failed" });
    if (params.mountedRef.current) {
      params.setRetryState(outcome.nextRetry);
      params.setSubmitError(outcome.message);
    }
  } catch (error) {
    if (!isDatabaseUnavailableError(error)) {
      params.logError("Calendar: failed to import .ics events.", error);
    }
    params.dispatchModal({ opId, type: "save-failed" });
    if (params.mountedRef.current) {
      params.setSubmitError(
        error instanceof Error
          ? error.message
          : "Could not import calendar events. Please try again.",
      );
    }
  }
}

function useIcsFilePicker(params: {
  readonly mountedRef: RefObject<boolean>;
  readonly onFileLoaded: (suggestedName: string) => void;
  readonly onResetErrors: () => void;
}) {
  const { mountedRef, onFileLoaded, onResetErrors } = params;
  const [fileState, setFileState] = useState<IcsFileState>({ status: "empty" });
  const readIdRef = useRef(0);

  const pickFile = useCallback(
    async (file: File) => {
      const readId = ++readIdRef.current;
      onResetErrors();
      setFileState({ fileName: file.name, status: "reading" });
      try {
        const rawText = await readIcsFileText(file);
        if (!mountedRef.current || readIdRef.current !== readId) return;
        setFileState({ fileName: file.name, rawText, status: "loaded" });
        onFileLoaded(suggestCalendarName(file.name, rawText));
      } catch (error) {
        if (!mountedRef.current || readIdRef.current !== readId) return;
        setFileState({
          fileName: file.name,
          message:
            error instanceof Error
              ? error.message
              : "Could not read .ics file.",
          status: "error",
        });
      }
    },
    [mountedRef, onFileLoaded, onResetErrors],
  );

  return { fileState, pickFile };
}

function useCalendarImportDestination(params: CalendarImportModalProps) {
  const canUseExisting = params.writableCalendars.length > 0;
  const canCreateNew = params.folderOptions.length > 0;
  const [mode, setMode] = useState<ImportDestinationMode>(() =>
    canUseExisting ? "existing" : "new",
  );
  const [selectedCalId, setSelectedCalId] = useState(() =>
    defaultWritableCalendarId(
      params.writableCalendars,
      params.hiddenCalendarSet,
    ),
  );
  const [newCalendarName, setNewCalendarName] = useState("");
  const [writerEntry, setWriterEntry] = useState<{
    readonly keyId: string;
    readonly writer: CalendarImportWriter;
  } | null>(null);
  const folderSelection = useCreateCalendarFolderSelection(
    params.defaultFolderId,
    params.folderOptions,
  );

  useEffect(() => {
    if (selectedCalId !== "" || params.writableCalendars.length === 0) return;
    setSelectedCalId(
      defaultWritableCalendarId(
        params.writableCalendars,
        params.hiddenCalendarSet,
      ),
    );
  }, [params.hiddenCalendarSet, params.writableCalendars, selectedCalId]);

  const effectiveMode = resolveEffectiveMode(
    mode,
    canUseExisting,
    canCreateNew,
  );
  const existingTarget =
    params.writableCalendars.find((c) => c.localId === selectedCalId) ?? null;
  const providerTarget = resolveProviderTarget(
    effectiveMode,
    existingTarget,
    folderSelection.selectedFolderId,
    folderSelection.localId,
  );
  const activeWriter =
    providerTarget && writerEntry?.keyId === providerTarget.keyId
      ? writerEntry.writer
      : null;

  return {
    activeWriter,
    canCreateNew,
    canUseExisting,
    effectiveMode,
    existingTarget,
    folderSelection,
    handleWriterChange: useCallback(
      (keyId: string, writer: CalendarImportWriter) =>
        setWriterEntry({ keyId, writer }),
      [],
    ),
    missingExistingTarget:
      effectiveMode === "existing" &&
      selectedCalId !== "" &&
      existingTarget === null &&
      params.writableCalendars.length > 0,
    newCalendarName,
    providerTarget,
    setMode,
    setNewCalendarName,
    setSelectedCalId,
  };
}

function useCalendarImportSubmit(params: {
  readonly canSubmit: boolean;
  readonly dest: ReturnType<typeof useCalendarImportDestination>;
  readonly modalProps: CalendarImportModalProps;
  readonly mountedRef: RefObject<boolean>;
  readonly parsedIcs: ParsedIcsCalendar | null;
  readonly retryState: ImportRetryState | null;
  readonly setRetryState: (next: ImportRetryState | null) => void;
  readonly setSubmitError: (message: string | null) => void;
}) {
  const { logError } = useLog();
  const submittingRef = useRef(false);

  return async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const { activeWriter, effectiveMode, newCalendarName, providerTarget } =
      params.dest;
    if (
      submittingRef.current ||
      !params.canSubmit ||
      !params.parsedIcs ||
      !providerTarget ||
      !activeWriter
    ) {
      return;
    }
    if (effectiveMode === "new" && newCalendarName.trim().length === 0) {
      params.setSubmitError("Enter a name for the new calendar.");
      return;
    }
    submittingRef.current = true;
    try {
      await performCalendarImport({
        dispatchModal: params.modalProps.dispatchModal,
        effectiveMode,
        hiddenCalendarSet: params.modalProps.hiddenCalendarSet,
        logError,
        mountedRef: params.mountedRef,
        newCalendarName,
        nextModalOpId: params.modalProps.nextModalOpId,
        onRevealCalendar: params.modalProps.onRevealCalendar,
        parsedIcs: params.parsedIcs,
        retryState: params.retryState,
        setRetryState: params.setRetryState,
        setSubmitError: params.setSubmitError,
        target: providerTarget,
        writer: activeWriter,
      });
    } finally {
      submittingRef.current = false;
    }
  };
}

export function useCalendarImportController(params: CalendarImportModalProps) {
  const mountedRef = useRef(true);
  const userEditedNameRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dest = useCalendarImportDestination(params);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryState, setRetryState] = useState<ImportRetryState | null>(null);
  const resetErrorsAndRetry = useCallback(() => {
    setSubmitError(null);
    setRetryState(null);
  }, []);
  const { setNewCalendarName: updateNewCalendarName } = dest;
  const applySuggestedName = useCallback(
    (suggested: string) => {
      if (!userEditedNameRef.current) {
        updateNewCalendarName(suggested);
      }
    },
    [updateNewCalendarName],
  );
  const { fileState, pickFile } = useIcsFilePicker({
    mountedRef,
    onFileLoaded: applySuggestedName,
    onResetErrors: resetErrorsAndRetry,
  });

  const parsedIcs = useMemo<ParsedIcsCalendar | null>(() => {
    if (fileState.status !== "loaded") return null;
    const defaultTimeZone =
      dest.effectiveMode === "existing"
        ? (dest.existingTarget?.timeZone ?? "")
        : "";
    return parseIcsCalendar(fileState.rawText, { defaultTimeZone });
  }, [dest.effectiveMode, dest.existingTarget?.timeZone, fileState]);

  const activeRetry =
    retryState && dest.providerTarget?.keyId === retryState.targetKeyId
      ? retryState
      : null;
  const saving = params.phase.status === "saving";
  const readyCount = parsedIcs?.events.length ?? 0;
  const pendingRetryCount = activeRetry?.failedDrafts.length ?? 0;
  const canSubmit =
    !saving &&
    (pendingRetryCount > 0 || readyCount > 0) &&
    dest.activeWriter?.ready === true &&
    dest.activeWriter.canWrite;

  const submit = useCalendarImportSubmit({
    canSubmit,
    dest,
    modalProps: params,
    mountedRef,
    parsedIcs,
    retryState: activeRetry,
    setRetryState,
    setSubmitError,
  });

  return {
    ...dest,
    canSubmit,
    fileState,
    parsedIcs,
    pendingRetryCount,
    pickFile,
    readyCount,
    saving,
    setMode: (nextMode: ImportDestinationMode) => {
      dest.setMode(nextMode);
      resetErrorsAndRetry();
    },
    setNewCalendarName: (value: string) => {
      userEditedNameRef.current = value.trim().length > 0;
      updateNewCalendarName(value);
      setSubmitError(null);
    },
    setSelectedCalId: (nextId: string) => {
      dest.setSelectedCalId(nextId);
      resetErrorsAndRetry();
    },
    submit,
    submitError,
  };
}
