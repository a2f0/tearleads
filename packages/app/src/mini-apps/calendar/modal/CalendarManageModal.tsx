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

function useCreateCalendarFolderSelection(
  defaultFolderId: string | null,
  folderOptions: ReadonlyArray<ContainerSelectOption>,
) {
  const [selection, setSelection] = useState<{
    readonly folderId: string;
    readonly localIdsByFolder: Readonly<Record<string, string>>;
  }>(() => {
    const initialFolderId = defaultFolderId ?? folderOptions[0]?.id ?? "";
    return {
      folderId: initialFolderId,
      localIdsByFolder: initialFolderId
        ? { [initialFolderId]: crypto.randomUUID() }
        : {},
    };
  });
  const selectedFolderId =
    folderOptions.find((option) => option.id === selection.folderId)?.id ??
    defaultFolderId ??
    folderOptions[0]?.id;
  const localId = selectedFolderId
    ? (selection.localIdsByFolder[selectedFolderId] ?? null)
    : null;

  useEffect(() => {
    if (!selectedFolderId) return;
    setSelection((prev) =>
      prev.localIdsByFolder[selectedFolderId]
        ? prev
        : {
            ...prev,
            localIdsByFolder: {
              ...prev.localIdsByFolder,
              [selectedFolderId]: crypto.randomUUID(),
            },
          },
    );
  }, [selectedFolderId]);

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

  return { localId, selectedFolderId, selectFolder };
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
  const folderSelectId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const { localId, selectedFolderId, selectFolder } =
    useCreateCalendarFolderSelection(defaultFolderId, folderOptions);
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

  if (!selectedFolderId) return null;

  const activeWriter =
    localId !== null && targetWriter?.folderId === selectedFolderId
      ? targetWriter.writer
      : null;

  const folderSlot = (
    <label className="calendar-event-form-field" htmlFor={folderSelectId}>
      <span>Folder</span>
      <MiniAppSelect
        disabled={phase.status === "saving"}
        id={folderSelectId}
        onChange={(event) => selectFolder(event.target.value)}
        value={selectedFolderId}
      >
        {folderOptions.map((option) => (
          <option key={option.id} value={option.id}>
            {option.secondaryLabel
              ? `${option.label} (${option.secondaryLabel})`
              : option.label}
          </option>
        ))}
      </MiniAppSelect>
    </label>
  );

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-label={CALENDAR_LABELS.createCalendarAction}
        aria-modal="true"
        role="dialog"
      >
        <div className="calendar-modal-body" ref={panelRef} tabIndex={-1}>
          {localId ? (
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
