import { useId, useState } from "react";
import { CalendarDeletePrompt } from "../../../document-types/calendar/CalendarDeletePrompt";
import { CalendarSegmentedControl } from "../CalendarSegmentedControl";

export type RecurringEditScope = "occurrence" | "series";

function recurringScopeOptions(occurrenceDate: string) {
  return [
    { label: `This occurrence (${occurrenceDate})`, value: "occurrence" },
    { label: "All events in series", value: "series" },
  ] as const;
}

export function CalendarRecurringScopePicker(params: {
  readonly disabled: boolean;
  readonly occurrenceDate: string;
  readonly onChange: (scope: RecurringEditScope) => void;
  readonly scope: RecurringEditScope;
}) {
  return (
    <CalendarSegmentedControl<RecurringEditScope>
      className="calendar-recurring-scope"
      disabled={params.disabled}
      label="Edit scope"
      onChange={params.onChange}
      options={recurringScopeOptions(params.occurrenceDate)}
      value={params.scope}
    />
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
  const { eventTitle, occurrenceDate } = params;
  const scopeName = useId();
  const [scope, setScope] = useState<RecurringEditScope>(params.defaultScope);
  const onlyOccurrence = scope === "occurrence";

  return (
    <CalendarDeletePrompt
      confirmLabel={onlyOccurrence ? "Delete Occurrence" : "Delete Series"}
      heading="Delete recurring event?"
      message={`Choose whether to remove only the ${occurrenceDate} occurrence of “${eventTitle || "Untitled event"}” or the recurring series (occurrences edited separately will remain).`}
      onCancel={params.onCancel}
      onConfirm={
        onlyOccurrence ? params.onDeleteOccurrence : params.onDeleteSeries
      }
      renderChoices={(deleting) => (
        <div className="calendar-recurring-delete-choices">
          {recurringScopeOptions(occurrenceDate).map((option) => (
            <label
              key={option.value}
              className="calendar-recurring-delete-choice"
            >
              <input
                checked={scope === option.value}
                disabled={deleting}
                name={scopeName}
                onChange={() => setScope(option.value)}
                type="radio"
                value={option.value}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      )}
    />
  );
}
