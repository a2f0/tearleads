import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { useCallback, useContext, useEffect, useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { useCalendarDocument } from "../../../document-types/calendar/useCalendarDocument";
import {
  DocumentContext,
  DocumentsProvider,
  useDocument,
} from "../../../stores/documents/DocumentsProvider";
import { CALENDAR_LABELS } from "../labels";
import {
  CalendarImportDestinationFields,
  IcsPreviewSummary,
} from "./CalendarImportFormParts";
import type { CalendarImportWriter } from "./calendarImportRunner";
import {
  type CalendarImportModalProps,
  useCalendarImportController,
} from "./useCalendarImportController";

function CalendarImportWriterBridge(params: {
  readonly keyId: string;
  readonly onWriterChange: (
    keyId: string,
    writer: CalendarImportWriter,
  ) => void;
}) {
  const { keyId, onWriterChange } = params;
  const store = useContext(DocumentContext);
  const document = useDocument();
  const calendar = useCalendarDocument();
  const { setStructuredFields } = document;
  useEffect(() => {
    onWriterChange(keyId, {
      addEvents: calendar.addEvents,
      canWrite: calendar.canWrite,
      ready: calendar.ready,
      saveCalendarMetadata: async (patch) => {
        if (!calendar.canWrite || !store) return false;
        await setStructuredFields(CALENDAR_DOCUMENT_KIND, patch);
        const snap = store.getSnapshot();
        return (
          snap.canWrite &&
          snap.unsaved === undefined &&
          Object.entries(patch).every(
            ([key, value]) =>
              value === "" || snap.structuredFields[key] === value,
          )
        );
      },
    });
  }, [
    calendar.addEvents,
    calendar.canWrite,
    calendar.ready,
    keyId,
    onWriterChange,
    setStructuredFields,
    store,
  ]);
  return null;
}

function importSubmitLabel(
  readyCount: number,
  pendingRetryCount: number,
): string {
  if (pendingRetryCount > 0) {
    return `Retry ${pendingRetryCount} Failed ${pendingRetryCount === 1 ? "Event" : "Events"}`;
  }
  if (readyCount <= 0) return CALENDAR_LABELS.importIcsAction;
  return `Import ${readyCount} ${readyCount === 1 ? "Event" : "Events"}`;
}

export function CalendarImportModal(params: CalendarImportModalProps) {
  const titleId = useId();
  const fileInputId = useId();
  const newNameId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const handleClose = useCallback(
    () => params.dispatchModal({ type: "close" }),
    [params.dispatchModal],
  );
  useModalEscapeAndFocusRestore(handleClose, panelRef);
  const state = useCalendarImportController(params);

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          {state.providerTarget ? (
            <DocumentsProvider
              key={state.providerTarget.keyId}
              containerId={state.providerTarget.containerId}
              {...(state.providerTarget.documentId === null
                ? {}
                : { documentId: state.providerTarget.documentId })}
              initialDocumentKind={CALENDAR_DOCUMENT_KIND}
              localId={state.providerTarget.localId}
            >
              <CalendarImportWriterBridge
                keyId={state.providerTarget.keyId}
                onWriterChange={state.handleWriterChange}
              />
            </DocumentsProvider>
          ) : null}
          <MiniAppModalForm
            noValidate
            onSubmit={(event) => {
              void state.submit(event);
            }}
          >
            <div className="calendar-modal-header">
              <h2 id={titleId}>{CALENDAR_LABELS.importIcsHeading}</h2>
            </div>
            <label className="calendar-event-form-field" htmlFor={fileInputId}>
              <span>iCalendar File (.ics)</span>
              <input
                accept=".ics,text/calendar"
                disabled={state.saving}
                id={fileInputId}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void state.pickFile(file);
                }}
                type="file"
              />
            </label>
            <IcsPreviewSummary
              parsed={state.parsedIcs}
              state={state.fileState}
            />
            <CalendarImportDestinationFields
              canCreateNew={state.canCreateNew}
              canUseExisting={state.canUseExisting}
              effectiveMode={state.effectiveMode}
              existingTarget={state.existingTarget}
              folderOptions={params.folderOptions}
              missingExistingTarget={state.missingExistingTarget}
              missingSelectedFolder={
                state.folderSelection.missingSelectedFolder
              }
              newCalendarName={state.newCalendarName}
              newNameId={newNameId}
              onChangeMode={state.setMode}
              onChangeNewCalendarName={state.setNewCalendarName}
              onSelectCalendar={state.setSelectedCalId}
              onSelectFolder={state.selectFolder}
              saving={state.saving}
              selectedFolderId={state.folderSelection.selectedFolderId}
              writableCalendars={params.writableCalendars}
            />
            {state.submitError ? (
              <p className="calendar-event-form-error" role="alert">
                {state.submitError}
              </p>
            ) : null}
            <MiniAppActions>
              <MiniAppButton
                disabled={state.saving}
                onClick={handleClose}
                type="button"
              >
                Cancel
              </MiniAppButton>
              <MiniAppButton
                disabled={!state.canSubmit}
                loading={state.saving}
                type="submit"
              >
                {importSubmitLabel(state.readyCount, state.pendingRetryCount)}
              </MiniAppButton>
            </MiniAppActions>
          </MiniAppModalForm>
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
