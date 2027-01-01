import {
  CALENDAR_COLORS,
  resolveCalendarColorId,
} from "@tearleads/app-domain/document-types/calendar/calendarColors";
import {
  CALENDAR_FIELDS,
  type CalendarDocumentFields,
} from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import { useId, useRef } from "react";
import {
  CalendarIcon,
  DownloadSimpleIcon,
  PlusIcon,
  UploadSimpleIcon,
} from "../../components/icons/themedIcons";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
} from "../shared/structured/StructuredDocument";
import { CalendarColorPicker } from "./CalendarColorPicker";
import { CalendarDeletePrompt } from "./CalendarDeletePrompt";

export function CalendarHeaderFields(params: {
  disabled: boolean;
  fields: CalendarDocumentFields;
  isEditing: boolean;
  onChange: (patch: Partial<CalendarDocumentFields>) => void;
}) {
  const { disabled, fields, isEditing, onChange } = params;
  const id = useId();
  const colorId = resolveCalendarColorId(fields.color);
  const colorOption = CALENDAR_COLORS.find((item) => item.id === colorId);

  if (!isEditing) {
    const readFields = [
      {
        displayValue: colorOption?.label ?? colorId,
        fieldKey: "color",
        label: "Color",
        value: colorId,
      },
      ...(fields.description.trim().length > 0
        ? [
            {
              fieldKey: "description",
              label: "Description",
              value: fields.description,
            },
          ]
        : []),
      ...(fields.timeZone.trim().length > 0
        ? [
            {
              fieldKey: "timeZone",
              label: "Time Zone",
              value: fields.timeZone,
            },
          ]
        : []),
    ];
    return <StructuredDocumentReadFields fields={readFields} />;
  }

  return (
    <StructuredDocumentFields>
      {CALENDAR_FIELDS.map((field) => {
        if (field.key === "color") {
          return (
            <div key={field.key} className="structured-document-field">
              <span>{field.label}</span>
              <CalendarColorPicker
                disabled={disabled}
                onChange={(nextColor) => onChange({ color: nextColor })}
                value={fields.color}
              />
            </div>
          );
        }
        return (
          <StructuredDocumentField
            key={field.key}
            inputId={`${id}-${field.key}`}
            label={field.label}
          >
            <input
              id={`${id}-${field.key}`}
              autoComplete="off"
              disabled={disabled}
              onChange={(event) =>
                onChange({ [field.key]: event.target.value })
              }
              placeholder={
                "placeholder" in field ? field.placeholder : undefined
              }
              value={fields[field.key]}
            />
          </StructuredDocumentField>
        );
      })}
    </StructuredDocumentFields>
  );
}

export function CalendarDocumentToolbar(params: {
  canWrite: boolean;
  creating: boolean;
  eventCount: number;
  exporting?: boolean | undefined;
  importing?: boolean | undefined;
  onCreate: () => void;
  onExportIcs: () => void;
  onImportIcsFile?: ((file: File) => void) | undefined;
  onOpenInCalendar: () => void;
  ready: boolean;
}) {
  const {
    canWrite,
    creating,
    eventCount,
    exporting = false,
    importing = false,
    onCreate,
    onExportIcs,
    onImportIcsFile,
    onOpenInCalendar,
    ready,
  } = params;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const transferBusy = exporting || importing;
  return (
    <div className="calendar-doc-toolbar">
      <span className="calendar-doc-count">
        {eventCount === 1 ? "1 event" : `${eventCount} events`}
      </span>
      <div className="calendar-doc-toolbar-actions">
        <MiniAppButton
          onClick={onOpenInCalendar}
          type="button"
          variant="ghost"
          withIcon
        >
          <CalendarIcon aria-hidden size={16} />
          Open in Calendar
        </MiniAppButton>
        <MiniAppButton
          disabled={!ready || transferBusy}
          loading={exporting}
          onClick={onExportIcs}
          type="button"
          variant="ghost"
          withIcon
        >
          <DownloadSimpleIcon aria-hidden size={16} />
          Export .ics
        </MiniAppButton>
        {canWrite && onImportIcsFile ? (
          <>
            <input
              accept=".ics,text/calendar"
              aria-label="Import .ics file"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) onImportIcsFile(file);
              }}
              ref={fileInputRef}
              type="file"
            />
            <MiniAppButton
              disabled={!ready || transferBusy}
              loading={importing}
              onClick={() => fileInputRef.current?.click()}
              type="button"
              variant="ghost"
              withIcon
            >
              <UploadSimpleIcon aria-hidden size={16} />
              Import .ics
            </MiniAppButton>
          </>
        ) : null}
        {canWrite ? (
          <MiniAppButton
            disabled={!ready || creating || transferBusy}
            onClick={onCreate}
            type="button"
            withIcon
          >
            <PlusIcon aria-hidden size={16} />
            New Event
          </MiniAppButton>
        ) : null}
      </div>
    </div>
  );
}

export function CalendarDeleteDialog(params: {
  eventTitle: string;
  onCancel: () => void;
  onConfirm: () => Promise<boolean>;
}) {
  return (
    <CalendarDeletePrompt
      confirmLabel="Delete"
      heading="Delete event?"
      message={`This removes “${params.eventTitle || "Untitled event"}” from the calendar.`}
      onCancel={params.onCancel}
      onConfirm={params.onConfirm}
    />
  );
}
