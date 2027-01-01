import type { ParsedIcsCalendar } from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import {
  CalendarFormError,
  CalendarFormInput,
} from "../../../document-types/calendar/CalendarFormParts";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import { CalendarSegmentedControl } from "../CalendarSegmentedControl";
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
    return <CalendarFormError message={state.message} />;
  }
  if (!parsed || parsed.events.length === 0) {
    return (
      <CalendarFormError
        message={
          parsed?.warnings[0] ?? "No importable events found in this file."
        }
      />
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
        <CalendarSegmentedControl
          disabled={saving}
          label="Import destination"
          onChange={onChangeMode}
          options={DESTINATION_MODES}
          value={effectiveMode}
        />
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
          <CalendarFormInput
            autoComplete="off"
            disabled={saving}
            id={newNameId}
            label="Calendar Name"
            onValue={onChangeNewCalendarName}
            placeholder="Imported Calendar"
            value={newCalendarName}
          />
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
