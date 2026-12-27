import type { CalendarColorId } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import { isValidIanaTimeZone } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInput,
  MiniAppModalForm,
} from "../../../components/mini-app/MiniAppLayout";
import { CalendarColorPicker } from "../../../document-types/calendar/CalendarColorPicker";
import { useLog } from "../../../providers/logging/LogProvider";
import type {
  CalendarModalEvent,
  CalendarWritableModalPhase,
} from "../model/calendarModalMachine";

interface CalendarMetadataDraft {
  readonly calendarName: string;
  readonly color: CalendarColorId;
  readonly description: string;
  readonly timeZone: string;
}

export interface CalendarMetadataWriter {
  readonly canWrite: boolean;
  readonly ready: boolean;
  readonly savePatch: (patch: Record<string, string>) => Promise<void>;
}

function isValidOptionalTimeZone(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || isValidIanaTimeZone(trimmed);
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

function validateMetadataDraft(draft: CalendarMetadataDraft): string | null {
  if (draft.calendarName.trim().length === 0) {
    return "Enter a calendar name.";
  }
  if (!isValidOptionalTimeZone(draft.timeZone)) {
    return "Enter a valid IANA time zone (for example America/New_York).";
  }
  return null;
}

function CalendarMetadataFields(params: {
  readonly disabled: boolean;
  readonly draft: CalendarMetadataDraft;
  readonly folderSlot?: ReactNode;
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

async function saveMetadataPatch(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly logError: (message: string, error: unknown) => void;
  readonly mountedRef: RefObject<boolean>;
  readonly nextModalOpId: () => number;
  readonly patch: Record<string, string>;
  readonly setError: (message: string | null) => void;
  readonly writer: CalendarMetadataWriter;
}): Promise<void> {
  const {
    dispatchModal,
    logError,
    mountedRef,
    nextModalOpId,
    patch,
    setError,
    writer,
  } = params;
  const opId = nextModalOpId();
  dispatchModal({ opId, type: "begin-save" });
  setError(null);
  try {
    await writer.savePatch(patch);
    dispatchModal({ opId, type: "save-succeeded" });
  } catch (saveError) {
    if (!isDatabaseUnavailableError(saveError)) {
      logError("Calendar: failed to save calendar settings.", saveError);
    }
    dispatchModal({ opId, type: "save-failed" });
    if (mountedRef.current) {
      setError("Could not save calendar. Please try again.");
    }
  }
}

export function CalendarMetadataForm(params: {
  readonly dispatchModal: Dispatch<CalendarModalEvent>;
  readonly folderSlot?: ReactNode;
  readonly initialDraft: CalendarMetadataDraft;
  readonly isCreate: boolean;
  readonly nextModalOpId: () => number;
  readonly phase: CalendarWritableModalPhase;
  readonly submitLabel: string;
  readonly title: string;
  readonly titleAction?: ReactNode;
  readonly writer: CalendarMetadataWriter | null;
}) {
  const {
    dispatchModal,
    folderSlot,
    initialDraft,
    isCreate,
    nextModalOpId,
    phase,
    submitLabel,
    title,
    titleAction,
    writer,
  } = params;
  const { logError } = useLog();
  const idPrefix = useId();
  const titleId = useId();
  const baselineRef = useRef<CalendarMetadataDraft>(initialDraft);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [draft, setDraft] = useState<CalendarMetadataDraft>(initialDraft);
  const [error, setError] = useState<string | null>(null);
  const submitting = phase.status === "saving";

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      submittingRef.current ||
      submitting ||
      !writer?.ready ||
      !writer.canWrite
    ) {
      return;
    }
    const validationError = validateMetadataDraft(draft);
    if (validationError !== null) {
      setError(validationError);
      return;
    }
    const patch = diffMetadataFields(baselineRef.current, draft, isCreate);
    if (Object.keys(patch).length === 0) {
      dispatchModal({ type: "close" });
      return;
    }
    submittingRef.current = true;
    try {
      await saveMetadataPatch({
        dispatchModal,
        logError,
        mountedRef,
        nextModalOpId,
        patch,
        setError,
        writer,
      });
    } finally {
      submittingRef.current = false;
    }
  };

  const disabled = !writer?.ready || !writer.canWrite || submitting;

  return (
    <MiniAppModalForm
      noValidate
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
        <MiniAppButton
          disabled={submitting}
          onClick={() => dispatchModal({ type: "close" })}
          type="button"
        >
          Cancel
        </MiniAppButton>
        <MiniAppButton disabled={disabled} loading={submitting} type="submit">
          {submitLabel}
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppModalForm>
  );
}
