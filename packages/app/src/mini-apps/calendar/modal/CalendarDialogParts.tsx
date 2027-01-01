import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import type { CalendarSourceRow } from "@tearleads/client-sdk";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useId,
} from "react";
import { ArrowSquareOutIcon } from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  MiniAppSelect,
} from "../../../components/mini-app/MiniAppLayout";
import {
  CalendarFormError,
  CalendarFormField,
} from "../../../document-types/calendar/CalendarFormParts";
import { DocumentsProvider } from "../../../stores/documents/DocumentsProvider";
import { CALENDAR_LABELS } from "../labels";

/** The frame of a calendar dialog; `bodyRef` is what gets the focus first. */
export function CalendarDialog({
  bodyRef,
  children,
  ...name
}: Pick<
  ComponentProps<typeof MiniAppModalPanel>,
  "aria-label" | "aria-labelledby"
> & {
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly children: ReactNode;
}) {
  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel {...name} aria-modal="true" role="dialog">
        <div className="calendar-modal-body" ref={bodyRef} tabIndex={-1}>
          {children}
        </div>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/** Opens a calendar's document. Key it by the calendar, so that each has its own. */
export function CalendarSourceProvider(params: {
  readonly children: ReactNode;
  readonly source: Pick<
    CalendarSourceRow,
    "containerId" | "documentId" | "localId"
  >;
}) {
  const { containerId, documentId, localId } = params.source;
  return (
    <DocumentsProvider
      containerId={containerId}
      {...(documentId === null ? {} : { documentId })}
      initialDocumentKind={CALENDAR_DOCUMENT_KIND}
      localId={localId}
    >
      {params.children}
    </DocumentsProvider>
  );
}

export function OpenInExplorerButton(params: {
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <MiniAppButton
      disabled={params.disabled}
      onClick={params.onClick}
      type="button"
      variant="ghost"
      withIcon
    >
      <ArrowSquareOutIcon aria-hidden size={14} />
      {CALENDAR_LABELS.openInExplorer}
    </MiniAppButton>
  );
}

/** Picks where something is saved. `missing`: the chosen place cannot be used any more. */
export function CalendarPlaceSelect(params: {
  readonly disabled: boolean;
  readonly label: string;
  readonly missing: boolean;
  readonly noun: "calendar" | "folder";
  readonly onChange: (id: string) => void;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
  readonly value: string;
}) {
  const { disabled, label, missing, noun, onChange, options, value } = params;
  const selectId = useId();
  return (
    <div className="calendar-event-form-field">
      <CalendarFormField id={selectId} label={label}>
        <MiniAppSelect
          disabled={disabled}
          id={selectId}
          onChange={(event) => onChange(event.target.value)}
          value={value}
        >
          {missing ? (
            <option disabled value="">{`Choose a ${noun}…`}</option>
          ) : null}
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </MiniAppSelect>
      </CalendarFormField>
      <CalendarFormError
        message={
          missing
            ? `The selected ${noun} is no longer writable. Choose another ${noun} to continue.`
            : null
        }
      />
    </div>
  );
}
