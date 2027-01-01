import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { ComponentProps, ReactNode } from "react";
import { MiniAppInput } from "../../components/mini-app/MiniAppLayout";

/** What each section of the event form gets. */
export interface CalendarEventFieldsProps {
  disabled: boolean;
  draft: CalendarEventDraft;
  idPrefix: string;
  onPatch: (patch: Partial<CalendarEventDraft>) => void;
}

/** A control of a calendar form under its label. */
export function CalendarFormField(params: {
  children: ReactNode;
  id: string;
  label: string;
}) {
  return (
    <label className="calendar-event-form-field" htmlFor={params.id}>
      <span>{params.label}</span>
      {params.children}
    </label>
  );
}

export function CalendarFormInput({
  id,
  label,
  onValue,
  ...input
}: Omit<ComponentProps<typeof MiniAppInput>, "id" | "onChange"> & {
  id: string;
  label: string;
  onValue: (value: string) => void;
}) {
  return (
    <CalendarFormField id={id} label={label}>
      <MiniAppInput
        id={id}
        onChange={(event) => onValue(event.target.value)}
        {...input}
      />
    </CalendarFormField>
  );
}

export function CalendarFormError(params: { message: string | null }) {
  return params.message ? (
    <p className="calendar-event-form-error" role="alert">
      {params.message}
    </p>
  ) : null;
}
