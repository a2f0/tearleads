import { type FormEvent, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";

export type RecurringEditScope = "occurrence" | "series";

export function CalendarRecurringScopePicker(params: {
  readonly disabled: boolean;
  readonly occurrenceDate: string;
  readonly onChange: (scope: RecurringEditScope) => void;
  readonly scope: RecurringEditScope;
}) {
  const { disabled, occurrenceDate, onChange, scope } = params;
  const options: ReadonlyArray<{
    readonly label: string;
    readonly value: RecurringEditScope;
  }> = [
    { label: `This occurrence (${occurrenceDate})`, value: "occurrence" },
    { label: "All events in series", value: "series" },
  ];
  return (
    <fieldset
      aria-label="Edit scope"
      className="calendar-segmented calendar-recurring-scope"
    >
      {options.map((option) => (
        <button
          key={option.value}
          aria-pressed={scope === option.value}
          className={
            scope === option.value
              ? "calendar-segmented-btn calendar-segmented-btn--active"
              : "calendar-segmented-btn"
          }
          disabled={disabled}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

export function CalendarRecurringDeleteDialog(params: {
  readonly defaultScope: RecurringEditScope;
  readonly eventTitle: string;
  readonly occurrenceDate: string;
  readonly onCancel: () => void;
  readonly onDeleteOccurrence: () => Promise<boolean>;
  readonly onDeleteSeries: () => Promise<boolean>;
}) {
  const {
    defaultScope,
    eventTitle,
    occurrenceDate,
    onCancel,
    onDeleteOccurrence,
    onDeleteSeries,
  } = params;
  const titleId = useId();
  const messageId = useId();
  const scopeName = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const deletingRef = useRef(false);
  const [deleteScope, setDeleteScope] =
    useState<RecurringEditScope>(defaultScope);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCancel = () => {
    if (!deletingRef.current) onCancel();
  };
  useModalEscapeAndFocusRestore(handleCancel, cancelButtonRef);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setError(null);
    try {
      const removed =
        deleteScope === "occurrence"
          ? await onDeleteOccurrence()
          : await onDeleteSeries();
      if (!removed) {
        setError("Could not delete event. Please try again.");
      }
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-describedby={messageId}
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          <h2 id={titleId}>Delete recurring event?</h2>
          <p id={messageId}>
            Choose whether to remove only the {occurrenceDate} occurrence of “
            {eventTitle || "Untitled event"}” or the recurring series
            (occurrences edited separately will remain).
          </p>
          <div className="calendar-recurring-delete-choices">
            <label className="calendar-recurring-delete-choice">
              <input
                checked={deleteScope === "occurrence"}
                disabled={deleting}
                name={scopeName}
                onChange={() => setDeleteScope("occurrence")}
                type="radio"
                value="occurrence"
              />
              <span>{`This occurrence (${occurrenceDate})`}</span>
            </label>
            <label className="calendar-recurring-delete-choice">
              <input
                checked={deleteScope === "series"}
                disabled={deleting}
                name={scopeName}
                onChange={() => setDeleteScope("series")}
                type="radio"
                value="series"
              />
              <span>All events in series</span>
            </label>
          </div>
          {error ? (
            <p className="calendar-event-form-error" role="alert">
              {error}
            </p>
          ) : null}
          <MiniAppActions>
            <MiniAppButton
              disabled={deleting}
              onClick={handleCancel}
              ref={cancelButtonRef}
              type="button"
            >
              Cancel
            </MiniAppButton>
            <MiniAppButton loading={deleting} type="submit" variant="danger">
              {deleteScope === "occurrence"
                ? "Delete Occurrence"
                : "Delete Series"}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
