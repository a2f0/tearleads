import { resolveCalendarColorId } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { type Dispatch, useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowSquareOutIcon,
  DownloadSimpleIcon,
} from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { exportCalendarToIcsFile } from "../../../document-types/calendar/calendarIcsExport";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import { useFileSaver } from "../../../providers/file-saver/FileSaverProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import {
  DocumentsProvider,
  useDocument,
} from "../../../stores/documents/DocumentsProvider";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { CALENDAR_LABELS } from "../labels";
import type {
  CalendarModalEvent,
  CalendarModalState,
  CalendarWritableModalPhase,
} from "../model/calendarModalMachine";
import {
  CalendarCreateFolderSelect,
  useCreateCalendarFolderSelection,
} from "./CalendarCreateFolderSelect";
import {
  CalendarMetadataForm,
  type CalendarMetadataWriter,
} from "./CalendarMetadataForm";

function CalendarMetadataTargetBridge(params: {
  readonly folderId: string;
  readonly onWriterChange: (
    folderId: string,
    writer: CalendarMetadataWriter,
  ) => void;
}) {
  const { folderId, onWriterChange } = params;
  const document = useDocument();
  const { canWrite, ready, setStructuredFields } = document;
  useEffect(() => {
    onWriterChange(folderId, {
      canWrite,
      ready,
      savePatch: (patch) =>
        setStructuredFields(CALENDAR_DOCUMENT_KIND, patch).then(() => {}),
    });
  }, [canWrite, folderId, onWriterChange, ready, setStructuredFields]);
  return null;
}

function CalendarCreateModal(params: {
  readonly defaultFolderId: string | null;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly nextModalOpId: () => number;
  readonly phase: CalendarWritableModalPhase;
}) {
  const {
    defaultFolderId,
    dispatchModal,
    folderOptions,
    nextModalOpId,
    phase,
  } = params;
  const panelRef = useRef<HTMLDivElement>(null);
  const {
    hasSelectedFolder,
    localId,
    missingSelectedFolder,
    selectedFolderId,
    selectFolder,
  } = useCreateCalendarFolderSelection(defaultFolderId, folderOptions);
  const [targetWriter, setTargetWriter] = useState<{
    readonly folderId: string;
    readonly writer: CalendarMetadataWriter;
  } | null>(null);

  const handleWriterChange = useCallback(
    (targetFolderId: string, writer: CalendarMetadataWriter) => {
      setTargetWriter({ folderId: targetFolderId, writer });
    },
    [],
  );

  useModalEscapeAndFocusRestore(() => {
    dispatchModal({ type: "close" });
  }, panelRef);

  if (!hasSelectedFolder && folderOptions.length === 0) {
    return null;
  }

  const activeWriter =
    selectedFolderId !== null &&
    localId !== null &&
    targetWriter?.folderId === selectedFolderId
      ? targetWriter.writer
      : null;

  const folderSlot = (
    <CalendarCreateFolderSelect
      disabled={phase.status === "saving" || folderOptions.length === 0}
      folderOptions={folderOptions}
      missingSelectedFolder={missingSelectedFolder}
      onChange={selectFolder}
      value={selectedFolderId ?? ""}
    />
  );

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-label={CALENDAR_LABELS.createCalendarAction}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          {selectedFolderId && localId ? (
            <DocumentsProvider
              key={localId}
              containerId={selectedFolderId}
              initialDocumentKind={CALENDAR_DOCUMENT_KIND}
              localId={localId}
            >
              <CalendarMetadataTargetBridge
                folderId={selectedFolderId}
                onWriterChange={handleWriterChange}
              />
            </DocumentsProvider>
          ) : null}
          <CalendarMetadataForm
            dispatchModal={dispatchModal}
            folderSlot={folderSlot}
            initialDraft={{
              calendarName: "",
              color: "blue",
              description: "",
              timeZone: "",
            }}
            isCreate
            nextModalOpId={nextModalOpId}
            phase={phase}
            submitLabel="Create Calendar"
            title={CALENDAR_LABELS.createCalendarAction}
            writer={activeWriter}
          />
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function useEditCalendarIcsExport(
  calendar: ReturnType<typeof useCalendarDocument>,
  fallbackTitle: string,
) {
  const fileSaver = useFileSaver();
  const { logError } = useLog();
  const [exportState, setExportState] = useState<
    | { readonly status: "idle" }
    | { readonly status: "exporting" }
    | { readonly message: string; readonly status: "error" }
  >({ status: "idle" });
  const exportingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const exportIcs = useCallback(async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExportState({ status: "exporting" });
    try {
      await exportCalendarToIcsFile(fileSaver, {
        calendarName: calendar.fields.calendarName || fallbackTitle,
        description: calendar.fields.description,
        events: calendar.events,
        timeZone: calendar.fields.timeZone,
      });
      if (mountedRef.current) setExportState({ status: "idle" });
    } catch (error) {
      logError("Calendar: failed to export .ics file.", error);
      if (mountedRef.current) {
        setExportState({
          message: "Could not export calendar. Please try again.",
          status: "error",
        });
      }
    } finally {
      exportingRef.current = false;
    }
  }, [calendar.events, calendar.fields, fallbackTitle, fileSaver, logError]);

  return { exportIcs, exportState };
}

function CalendarEditFormInsideProvider(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly nextModalOpId: () => number;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly phase: CalendarWritableModalPhase;
  readonly source: CalendarSourceRow;
}) {
  const { dispatchModal, nextModalOpId, onOpenInExplorer, phase, source } =
    params;
  const document = useDocument();
  const calendar = useCalendarDocument();
  const { exportIcs, exportState } = useEditCalendarIcsExport(
    calendar,
    source.title,
  );

  if (!document.ready) {
    return <p className="calendar-modal-loading">Loading calendar…</p>;
  }

  const live = calendar.fields;
  const writer: CalendarMetadataWriter = {
    canWrite: document.canWrite,
    ready: document.ready,
    savePatch: (patch) =>
      document
        .setStructuredFields(CALENDAR_DOCUMENT_KIND, patch)
        .then(() => {}),
  };

  return (
    <>
      <CalendarMetadataForm
        dispatchModal={dispatchModal}
        initialDraft={{
          calendarName: live.calendarName,
          color: resolveCalendarColorId(live.color),
          description: live.description,
          timeZone: live.timeZone,
        }}
        isCreate={false}
        nextModalOpId={nextModalOpId}
        phase={phase}
        submitLabel="Save Calendar"
        title={CALENDAR_LABELS.editCalendarAction}
        titleAction={
          <div className="calendar-modal-header-actions">
            <MiniAppButton
              disabled={
                phase.status === "saving" || exportState.status === "exporting"
              }
              onClick={() => {
                void exportIcs();
              }}
              type="button"
              variant="ghost"
              withIcon
            >
              <DownloadSimpleIcon aria-hidden size={14} />
              {CALENDAR_LABELS.exportIcsAction}
            </MiniAppButton>
            <MiniAppButton
              disabled={phase.status === "saving"}
              onClick={() => {
                dispatchModal({ type: "close" });
                onOpenInExplorer(source.containerId, source.localId);
              }}
              type="button"
              variant="ghost"
              withIcon
            >
              <ArrowSquareOutIcon aria-hidden size={14} />
              {CALENDAR_LABELS.openInExplorer}
            </MiniAppButton>
          </div>
        }
        writer={writer}
      />
      {exportState.status === "error" ? (
        <p className="calendar-event-form-error" role="alert">
          {exportState.message}
        </p>
      ) : null}
    </>
  );
}

function CalendarEditModal(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly nextModalOpId: () => number;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly phase: CalendarWritableModalPhase;
  readonly source: CalendarSourceRow;
}) {
  const { dispatchModal, nextModalOpId, onOpenInExplorer, phase, source } =
    params;
  const panelRef = useRef<HTMLDivElement>(null);

  useModalEscapeAndFocusRestore(() => {
    dispatchModal({ type: "close" });
  }, panelRef);

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-label={CALENDAR_LABELS.editCalendarAction}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          <DocumentsProvider
            key={source.localId}
            containerId={source.containerId}
            {...(source.documentId === null
              ? {}
              : { documentId: source.documentId })}
            initialDocumentKind={CALENDAR_DOCUMENT_KIND}
            localId={source.localId}
          >
            <CalendarEditFormInsideProvider
              dispatchModal={dispatchModal}
              nextModalOpId={nextModalOpId}
              onOpenInExplorer={onOpenInExplorer}
              phase={phase}
              source={source}
            />
          </DocumentsProvider>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function CalendarManageModalHost(params: {
  readonly defaultFolderId: string | null;
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly modal: CalendarModalState;
  readonly nextModalOpId: () => number;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
}) {
  const {
    defaultFolderId,
    dispatchModal,
    folderOptions,
    modal,
    nextModalOpId,
    onOpenInExplorer,
  } = params;
  if (modal.status === "creating-calendar") {
    return (
      <CalendarCreateModal
        defaultFolderId={defaultFolderId}
        dispatchModal={dispatchModal}
        folderOptions={folderOptions}
        nextModalOpId={nextModalOpId}
        phase={modal.phase}
      />
    );
  }
  if (modal.status === "editing-calendar") {
    return (
      <CalendarEditModal
        dispatchModal={dispatchModal}
        nextModalOpId={nextModalOpId}
        onOpenInExplorer={onOpenInExplorer}
        phase={modal.phase}
        source={modal.source}
      />
    );
  }
  return null;
}
