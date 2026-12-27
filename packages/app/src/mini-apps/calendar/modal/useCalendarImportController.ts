import {
  detectLocalIanaTimeZone,
  type ParsedIcsCalendar,
  parseIcsCalendar,
} from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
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
import {
  buildImportProgressKey,
  type CalendarImportWriter,
  type ImportProviderTarget,
  type ImportRetryState,
  performCalendarImport,
} from "./calendarImportRunner";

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
): ImportProviderTarget | null {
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

function suggestCalendarName(
  fileName: string,
  parsedCalendarName: string,
): string {
  return (
    parsedCalendarName ||
    fileName.replace(/\.ics$/iu, "").trim() ||
    "Imported Calendar"
  );
}

function useIcsFilePicker(params: {
  readonly mountedRef: RefObject<boolean>;
  readonly onResetErrors: () => void;
}) {
  const { mountedRef, onResetErrors } = params;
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
    [mountedRef, onResetErrors],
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
  const providerTarget = useMemo(
    () =>
      resolveProviderTarget(
        effectiveMode,
        existingTarget,
        folderSelection.selectedFolderId,
        folderSelection.localId,
      ),
    [
      effectiveMode,
      existingTarget,
      folderSelection.localId,
      folderSelection.selectedFolderId,
    ],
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
  readonly defaultTimeZone: string;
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
        defaultTimeZone: params.defaultTimeZone,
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

function useImportRetryStore(progressKey: string | null) {
  const [retryByKey, setRetryByKey] = useState<
    ReadonlyMap<string, ImportRetryState>
  >(() => new Map());
  const activeRetry = progressKey
    ? (retryByKey.get(progressKey) ?? null)
    : null;
  const updateActiveRetry = useCallback(
    (next: ImportRetryState | null) => {
      if (!progressKey) return;
      setRetryByKey((prev) => {
        const copy = new Map(prev);
        if (next === null) copy.delete(progressKey);
        else copy.set(progressKey, next);
        return copy;
      });
    },
    [progressKey],
  );
  return { activeRetry, updateActiveRetry };
}

function useSuggestedCalendarNameSync(params: {
  readonly fileState: IcsFileState;
  readonly parsedIcs: ParsedIcsCalendar | null;
  readonly updateNewCalendarName: (value: string) => void;
  readonly userEditedNameRef: RefObject<boolean>;
}) {
  const { fileState, parsedIcs, updateNewCalendarName, userEditedNameRef } =
    params;
  const lastSuggestedRawTextRef = useRef<string | null>(null);
  useEffect(() => {
    if (fileState.status !== "loaded" || !parsedIcs) return;
    if (lastSuggestedRawTextRef.current === fileState.rawText) return;
    lastSuggestedRawTextRef.current = fileState.rawText;
    if (!userEditedNameRef.current) {
      updateNewCalendarName(
        suggestCalendarName(fileState.fileName, parsedIcs.calendarName),
      );
    }
  }, [fileState, parsedIcs, updateNewCalendarName, userEditedNameRef]);
}

function useMountedRef(): RefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

export function useCalendarImportController(params: CalendarImportModalProps) {
  const mountedRef = useMountedRef();
  const userEditedNameRef = useRef(false);

  const dest = useCalendarImportDestination(params);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const clearSubmitError = useCallback(() => setSubmitError(null), []);
  const { setNewCalendarName: updateNewCalendarName } = dest;
  const { fileState, pickFile } = useIcsFilePicker({
    mountedRef,
    onResetErrors: clearSubmitError,
  });

  const viewerTimeZone = useMemo(() => detectLocalIanaTimeZone(), []);
  const defaultTimeZone =
    dest.effectiveMode === "existing"
      ? dest.existingTarget?.timeZone || viewerTimeZone
      : viewerTimeZone;
  const parsedIcs = useMemo<ParsedIcsCalendar | null>(() => {
    if (fileState.status !== "loaded") return null;
    return parseIcsCalendar(fileState.rawText, { defaultTimeZone });
  }, [defaultTimeZone, fileState]);

  useSuggestedCalendarNameSync({
    fileState,
    parsedIcs,
    updateNewCalendarName,
    userEditedNameRef,
  });

  const progressKey =
    fileState.status === "loaded" && dest.providerTarget
      ? buildImportProgressKey(fileState.rawText, dest.providerTarget.localId)
      : null;
  const { activeRetry, updateActiveRetry } = useImportRetryStore(progressKey);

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
    defaultTimeZone,
    dest,
    modalProps: params,
    mountedRef,
    parsedIcs,
    retryState: activeRetry,
    setRetryState: updateActiveRetry,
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
    selectFolder: (folderId: string) => {
      if (folderId === dest.folderSelection.selectedFolderId) return;
      dest.folderSelection.selectFolder(folderId);
      setSubmitError(null);
    },
    setMode: (nextMode: ImportDestinationMode) => {
      if (nextMode === dest.effectiveMode) return;
      dest.setMode(nextMode);
      setSubmitError(null);
    },
    setNewCalendarName: (value: string) => {
      userEditedNameRef.current = value.trim().length > 0;
      updateNewCalendarName(value);
      setSubmitError(null);
    },
    setSelectedCalId: (nextId: string) => {
      if (nextId === dest.existingTarget?.localId) return;
      dest.setSelectedCalId(nextId);
      setSubmitError(null);
    },
    submit,
    submitError,
  };
}
