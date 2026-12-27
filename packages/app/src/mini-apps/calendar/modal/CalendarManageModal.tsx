import { resolveCalendarColorId } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import {
  CALENDAR_DOCUMENT_KIND,
  readCalendarFieldValues,
} from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  MiniAppSelect,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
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

function defaultFolderSelectionId(
  defaultFolderId: string | null,
  folderOptions: ReadonlyArray<ContainerSelectOption>,
): string {
  return (
    (defaultFolderId &&
      folderOptions.find((option) => option.id === defaultFolderId)?.id) ??
    folderOptions[0]?.id ??
    ""
  );
}

function useCreateCalendarFolderSelection(
  defaultFolderId: string | null,
  folderOptions: ReadonlyArray<ContainerSelectOption>,
) {
  const [selection, setSelection] = useState<{
    readonly folderId: string;
    readonly localIdsByFolder: Readonly<Record<string, string>>;
  }>(() => {
    const initialFolderId = defaultFolderSelectionId(
      defaultFolderId,
      folderOptions,
    );
    return {
      folderId: initialFolderId,
      localIdsByFolder: initialFolderId
        ? { [initialFolderId]: crypto.randomUUID() }
        : {},
    };
  });

  useEffect(() => {
    if (selection.folderId !== "" || folderOptions.length === 0) return;
    const nextFolderId = defaultFolderSelectionId(
      defaultFolderId,
      folderOptions,
    );
    if (!nextFolderId) return;
    setSelection((prev) =>
      prev.folderId !== ""
        ? prev
        : {
            folderId: nextFolderId,
            localIdsByFolder: prev.localIdsByFolder[nextFolderId]
              ? prev.localIdsByFolder
              : {
                  ...prev.localIdsByFolder,
                  [nextFolderId]: crypto.randomUUID(),
                },
          },
    );
  }, [defaultFolderId, folderOptions, selection.folderId]);

  const selectedFolderId =
    selection.folderId === ""
      ? null
      : (folderOptions.find((option) => option.id === selection.folderId)?.id ??
        null);
  const missingSelectedFolder =
    selection.folderId !== "" &&
    selectedFolderId === null &&
    folderOptions.length > 0;
  const localId = selectedFolderId
    ? (selection.localIdsByFolder[selectedFolderId] ?? null)
    : null;

  const selectFolder = useCallback((nextFolderId: string) => {
    setSelection((prev) => ({
      folderId: nextFolderId,
      localIdsByFolder: prev.localIdsByFolder[nextFolderId]
        ? prev.localIdsByFolder
        : {
            ...prev.localIdsByFolder,
            [nextFolderId]: crypto.randomUUID(),
          },
    }));
  }, []);

  return {
    hasSelectedFolder: selection.folderId !== "",
    localId,
    missingSelectedFolder,
    selectedFolderId,
    selectFolder,
  };
}

function CalendarCreateFolderSelect(params: {
  readonly disabled: boolean;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly missingSelectedFolder: boolean;
  readonly onChange: (folderId: string) => void;
  readonly value: string;
}) {
  const { disabled, folderOptions, missingSelectedFolder, onChange, value } =
    params;
  const folderSelectId = useId();
  return (
    <div className="calendar-event-form-field">
      <label className="calendar-event-form-field" htmlFor={folderSelectId}>
        <span>Folder</span>
        <MiniAppSelect
          disabled={disabled}
          id={folderSelectId}
          onChange={(event) => onChange(event.target.value)}
          value={value}
        >
          {missingSelectedFolder ? (
            <option disabled value="">
              Choose a folder…
            </option>
          ) : null}
          {folderOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.secondaryLabel
                ? `${option.label} (${option.secondaryLabel})`
                : option.label}
            </option>
          ))}
        </MiniAppSelect>
      </label>
      {missingSelectedFolder ? (
        <p className="calendar-event-form-error" role="alert">
          The selected folder is no longer writable. Choose another folder to
          continue.
        </p>
      ) : null}
    </div>
  );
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

  if (!document.ready) {
    return <p className="calendar-modal-loading">Loading calendar…</p>;
  }

  const live = readCalendarFieldValues(document.structuredFields);
  const writer: CalendarMetadataWriter = {
    canWrite: document.canWrite,
    ready: document.ready,
    savePatch: (patch) =>
      document
        .setStructuredFields(CALENDAR_DOCUMENT_KIND, patch)
        .then(() => {}),
  };

  return (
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
      }
      writer={writer}
    />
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
