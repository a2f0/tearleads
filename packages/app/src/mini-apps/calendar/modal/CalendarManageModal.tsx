import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { type FormEvent, useId, useRef, useState } from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  MiniAppSelect,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { CalendarColorPicker } from "../../../document-types/calendar/CalendarColorPicker";
import {
  type CalendarColorId,
  resolveCalendarColorId,
} from "../../../document-types/calendar/calendarColors";
import { CALENDAR_DOCUMENT_KIND } from "../../../document-types/calendar/calendarDocumentDefinition";
import {
  DocumentsProvider,
  useDocument,
} from "../../../stores/documents/DocumentsProvider";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { CALENDAR_LABELS } from "../labels";
import type { CalendarModalState } from "../model/calendarModalMachine";

interface CalendarMetadataDraft {
  readonly calendarName: string;
  readonly color: CalendarColorId;
  readonly description: string;
  readonly timeZone: string;
}

function isValidOptionalTimeZone(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function CalendarMetadataFields(params: {
  readonly disabled: boolean;
  readonly draft: CalendarMetadataDraft;
  readonly folderSlot?: React.ReactNode;
  readonly idPrefix: string;
  readonly onPatch: (patch: Partial<CalendarMetadataDraft>) => void;
}) {
  const { disabled, draft, folderSlot, idPrefix, onPatch } = params;
  return (
    <>
      <label className="calendar-event-form-field" htmlFor={`${idPrefix}-name`}>
        <span>Calendar Name</span>
        <MiniAppInput
          id={`${idPrefix}-name`}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => onPatch({ calendarName: event.target.value })}
          placeholder="Family"
          required
          value={draft.calendarName}
        />
      </label>
      <div className="calendar-event-form-field">
        <span>Color</span>
        <CalendarColorPicker
          disabled={disabled}
          onChange={(color) => onPatch({ color })}
          value={draft.color}
        />
      </div>
      {folderSlot ?? null}
      <label className="calendar-event-form-field" htmlFor={`${idPrefix}-desc`}>
        <span>Description</span>
        <MiniAppInput
          id={`${idPrefix}-desc`}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => onPatch({ description: event.target.value })}
          placeholder="Shared household events"
          value={draft.description}
        />
      </label>
      <label className="calendar-event-form-field" htmlFor={`${idPrefix}-tz`}>
        <span>Time Zone</span>
        <MiniAppInput
          id={`${idPrefix}-tz`}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => onPatch({ timeZone: event.target.value })}
          placeholder="America/New_York"
          value={draft.timeZone}
        />
      </label>
    </>
  );
}

function diffMetadataFields(
  baseline: CalendarMetadataDraft,
  next: CalendarMetadataDraft,
  includeAll: boolean,
): Record<string, string> {
  const after = {
    calendarName: next.calendarName.trim(),
    color: next.color,
    description: next.description.trim(),
    timeZone: next.timeZone.trim(),
  };
  if (includeAll) return after;
  const before = {
    calendarName: baseline.calendarName.trim(),
    color: baseline.color,
    description: baseline.description.trim(),
    timeZone: baseline.timeZone.trim(),
  };
  const patch: Record<string, string> = {};
  const keys: ReadonlyArray<keyof typeof before> = [
    "calendarName",
    "color",
    "description",
    "timeZone",
  ];
  for (const key of keys) {
    if (before[key] !== after[key]) {
      patch[key] = after[key];
    }
  }
  return patch;
}

function CalendarMetadataFormInsideProvider(params: {
  readonly folderSlot?: React.ReactNode;
  readonly initialDraft: CalendarMetadataDraft;
  readonly isCreate: boolean;
  readonly onCancel: () => void;
  readonly onSaved: () => void;
  readonly submitLabel: string;
  readonly title: string;
  readonly titleAction?: React.ReactNode;
}) {
  const {
    folderSlot,
    initialDraft,
    isCreate,
    onCancel,
    onSaved,
    submitLabel,
    title,
    titleAction,
  } = params;
  const document = useDocument();
  const idPrefix = useId();
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const baselineRef = useRef<CalendarMetadataDraft>(initialDraft);
  const submittingRef = useRef(false);
  const [draft, setDraft] = useState<CalendarMetadataDraft>(initialDraft);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useModalEscapeAndFocusRestore(() => {
    if (!submittingRef.current) onCancel();
  }, bodyRef);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    const trimmedName = draft.calendarName.trim();
    if (trimmedName.length === 0) {
      setError("Enter a calendar name.");
      return;
    }
    if (!isValidOptionalTimeZone(draft.timeZone)) {
      setError("Enter a valid IANA time zone (for example America/New_York).");
      return;
    }
    const patch = diffMetadataFields(baselineRef.current, draft, isCreate);
    if (Object.keys(patch).length === 0) {
      onSaved();
      return;
    }
    submittingRef.current = true;
    setError(null);
    setSubmitting(true);
    try {
      await document.setStructuredFields(CALENDAR_DOCUMENT_KIND, patch);
      onSaved();
    } catch {
      setError("Could not save calendar. Please try again.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const disabled = !document.ready || !document.canWrite || submitting;

  return (
    <div className="calendar-modal-body" ref={bodyRef} tabIndex={-1}>
      <MiniAppModalForm
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
      >
        <div className="calendar-modal-header">
          <h2 id={titleId}>{title}</h2>
          {titleAction ?? null}
        </div>
        <CalendarMetadataFields
          disabled={disabled}
          draft={draft}
          folderSlot={folderSlot}
          idPrefix={idPrefix}
          onPatch={(patch) => {
            setDraft((current) => ({ ...current, ...patch }));
            setError(null);
          }}
        />
        {error ? (
          <p className="calendar-event-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <MiniAppActions>
          <MiniAppButton disabled={submitting} onClick={onCancel} type="button">
            Cancel
          </MiniAppButton>
          <MiniAppButton disabled={disabled} loading={submitting} type="submit">
            {submitLabel}
          </MiniAppButton>
        </MiniAppActions>
      </MiniAppModalForm>
    </div>
  );
}

function CalendarCreateModal(params: {
  readonly defaultFolderId: string | null;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly onClose: () => void;
}) {
  const { defaultFolderId, folderOptions, onClose } = params;
  const folderSelectId = useId();
  const [localId] = useState<string>(() => crypto.randomUUID());
  const [folderId, setFolderId] = useState<string>(
    () => defaultFolderId ?? folderOptions[0]?.id ?? "",
  );

  const selectedFolderId =
    folderOptions.find((option) => option.id === folderId)?.id ??
    defaultFolderId ??
    folderOptions[0]?.id;
  if (!selectedFolderId) return null;

  const folderSlot = (
    <label className="calendar-event-form-field" htmlFor={folderSelectId}>
      <span>Folder</span>
      <MiniAppSelect
        id={folderSelectId}
        onChange={(event) => setFolderId(event.target.value)}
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
        <DocumentsProvider
          key={localId}
          containerId={selectedFolderId}
          initialDocumentKind={CALENDAR_DOCUMENT_KIND}
          localId={localId}
        >
          <CalendarMetadataFormInsideProvider
            folderSlot={folderSlot}
            initialDraft={{
              calendarName: "",
              color: "blue",
              description: "",
              timeZone: "",
            }}
            isCreate
            onCancel={onClose}
            onSaved={onClose}
            submitLabel="Create Calendar"
            title={CALENDAR_LABELS.createCalendarAction}
          />
        </DocumentsProvider>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

function CalendarEditModal(params: {
  readonly onClose: () => void;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
  readonly source: CalendarSourceRow;
}) {
  const { onClose, onOpenInExplorer, source } = params;

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-label={CALENDAR_LABELS.editCalendarAction}
        aria-modal="true"
        role="dialog"
      >
        <DocumentsProvider
          key={source.localId}
          containerId={source.containerId}
          {...(source.documentId === null
            ? {}
            : { documentId: source.documentId })}
          initialDocumentKind={CALENDAR_DOCUMENT_KIND}
          localId={source.localId}
        >
          <CalendarMetadataFormInsideProvider
            initialDraft={{
              calendarName: source.title,
              color: resolveCalendarColorId(source.color),
              description: source.description ?? "",
              timeZone: source.timeZone ?? "",
            }}
            isCreate={false}
            onCancel={onClose}
            onSaved={onClose}
            submitLabel="Save Calendar"
            title={CALENDAR_LABELS.editCalendarAction}
            titleAction={
              <MiniAppButton
                onClick={() => {
                  onClose();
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
          />
        </DocumentsProvider>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function CalendarManageModalHost(params: {
  readonly defaultFolderId: string | null;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly modal: CalendarModalState;
  readonly onClose: () => void;
  readonly onOpenInExplorer: (containerId: string, localId: string) => void;
}) {
  const { defaultFolderId, folderOptions, modal, onClose, onOpenInExplorer } =
    params;
  if (modal.status === "creating-calendar") {
    return (
      <CalendarCreateModal
        defaultFolderId={defaultFolderId}
        folderOptions={folderOptions}
        onClose={onClose}
      />
    );
  }
  if (modal.status === "editing-calendar") {
    return (
      <CalendarEditModal
        onClose={onClose}
        onOpenInExplorer={onOpenInExplorer}
        source={modal.source}
      />
    );
  }
  return null;
}
