import type { ParsedIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { MiniAppInput } from "../../../components/mini-app/MiniAppLayout";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { CalendarCreateFolderSelect } from "./CalendarCreateFolderSelect";
import { CalendarTargetSelect } from "./CalendarEventTargetSelect";

export type IcsFileState =
  | { readonly status: "empty" }
  | { readonly fileName: string; readonly status: "reading" }
  | {
      readonly fileName: string;
      readonly message: string;
      readonly status: "error";
    }
  | {
      readonly fileName: string;
      readonly rawText: string;
      readonly status: "loaded";
    };

export type ImportDestinationMode = "existing" | "new";

function IcsWarningsList({
  warnings,
}: {
  readonly warnings: ReadonlyArray<string>;
}) {
  if (warnings.length === 0) return null;
  const hiddenCount = warnings.length - 5;
  return (
    <ul className="calendar-import-warnings">
      {warnings.slice(0, 5).map((warning) => (
        <li key={warning}>{warning}</li>
      ))}
      {hiddenCount > 0 ? (
        <li>
          {`+${hiddenCount} more ${hiddenCount === 1 ? "warning" : "warnings"}`}
        </li>
      ) : null}
    </ul>
  );
}

export function IcsPreviewSummary(params: {
  readonly parsed: ParsedIcsCalendar | null;
  readonly state: IcsFileState;
}) {
  const { parsed, state } = params;
  if (state.status === "empty") return null;
  if (state.status === "reading") {
    return <p className="calendar-import-summary">Reading {state.fileName}…</p>;
  }
  if (state.status === "error") {
    return (
      <p className="calendar-event-form-error" role="alert">
        {state.message}
      </p>
    );
  }
  if (!parsed || parsed.events.length === 0) {
    return (
      <p className="calendar-event-form-error" role="alert">
        {parsed?.warnings[0] ?? "No importable events found in this file."}
      </p>
    );
  }
  const countLabel =
    parsed.events.length === 1
      ? "1 event ready to import"
      : `${parsed.events.length} events ready to import`;
  return (
    <div className="calendar-import-summary" role="status">
      <p className="calendar-import-summary-line">
        <strong>{state.fileName}</strong>: {countLabel}
        {parsed.skippedCount > 0 ? ` (${parsed.skippedCount} skipped)` : ""}.
      </p>
      <IcsWarningsList warnings={parsed.warnings} />
    </div>
  );
}

const DESTINATION_MODES: ReadonlyArray<{
  readonly label: string;
  readonly value: ImportDestinationMode;
}> = [
  { label: "Existing Calendar", value: "existing" },
  { label: "New Calendar", value: "new" },
];

export function CalendarImportDestinationFields(params: {
  readonly canCreateNew: boolean;
  readonly canUseExisting: boolean;
  readonly effectiveMode: ImportDestinationMode;
  readonly existingTarget: CalendarSourceRow | null;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly missingExistingTarget: boolean;
  readonly missingSelectedFolder: boolean;
  readonly newCalendarName: string;
  readonly newNameId: string;
  readonly onChangeMode: (mode: ImportDestinationMode) => void;
  readonly onChangeNewCalendarName: (value: string) => void;
  readonly onSelectCalendar: (localId: string) => void;
  readonly onSelectFolder: (folderId: string) => void;
  readonly saving: boolean;
  readonly selectedFolderId: string | null;
  readonly writableCalendars: ReadonlyArray<CalendarSourceRow>;
}) {
  const {
    canCreateNew,
    canUseExisting,
    effectiveMode,
    existingTarget,
    folderOptions,
    missingExistingTarget,
    missingSelectedFolder,
    newCalendarName,
    newNameId,
    onChangeMode,
    onChangeNewCalendarName,
    onSelectCalendar,
    onSelectFolder,
    saving,
    selectedFolderId,
    writableCalendars,
  } = params;

  return (
    <>
      {canUseExisting && canCreateNew ? (
        <fieldset
          aria-label="Import destination"
          className="calendar-segmented"
        >
          {DESTINATION_MODES.map((option) => (
            <button
              aria-pressed={effectiveMode === option.value}
              className={
                effectiveMode === option.value
                  ? "calendar-segmented-btn calendar-segmented-btn--active"
                  : "calendar-segmented-btn"
              }
              disabled={saving}
              key={option.value}
              onClick={() => onChangeMode(option.value)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </fieldset>
      ) : null}

      {effectiveMode === "existing" && canUseExisting ? (
        <CalendarTargetSelect
          disabled={saving}
          missingSelectedTarget={missingExistingTarget}
          onChange={onSelectCalendar}
          value={existingTarget?.localId ?? ""}
          writableCalendars={writableCalendars}
        />
      ) : (
        <>
          <label className="calendar-event-form-field" htmlFor={newNameId}>
            <span>Calendar Name</span>
            <MiniAppInput
              autoComplete="off"
              disabled={saving}
              id={newNameId}
              onChange={(event) => onChangeNewCalendarName(event.target.value)}
              placeholder="Imported Calendar"
              value={newCalendarName}
            />
          </label>
          <CalendarCreateFolderSelect
            disabled={saving || folderOptions.length === 0}
            folderOptions={folderOptions}
            missingSelectedFolder={missingSelectedFolder}
            onChange={onSelectFolder}
            value={selectedFolderId ?? ""}
          />
        </>
      )}
    </>
  );
}
