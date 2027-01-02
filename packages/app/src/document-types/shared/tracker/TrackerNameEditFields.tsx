import { type ReactNode, useId } from "react";
import { MiniAppInput } from "../../../components/mini-app/MiniAppLayout";
import {
  StructuredDocumentField,
  StructuredDocumentFields,
} from "../structured/StructuredDocument";
import type { TrackerFieldsProps } from "./TrackerDocument";
import type { TrackerRow } from "./trackerRows";

/** The fields of a tracker that the reader can name. */
export interface NamedTrackerFieldsProps<Row extends TrackerRow, QuickEntry>
  extends TrackerFieldsProps<Row, QuickEntry> {
  name: string;
  onRename: (name: string) => void;
}

/**
 * The tracker edit pane's name field. Every tracker document names itself the
 * same way, differing only in strings; per-type extras render after it.
 */
export function TrackerNameEditFields(props: {
  readonly ariaLabel: string;
  readonly children?: ReactNode;
  readonly controlsDisabled: boolean;
  readonly label: string;
  readonly placeholder: string;
  readonly tracker: {
    readonly name: string;
    readonly onRename: (name: string) => void;
    readonly ready: boolean;
  };
}) {
  const inputId = useId();
  const { tracker } = props;
  return (
    <StructuredDocumentFields>
      <StructuredDocumentField inputId={inputId} label={props.label}>
        <MiniAppInput
          id={inputId}
          aria-label={props.ariaLabel}
          value={tracker.name}
          onChange={(event) => tracker.onRename(event.target.value)}
          placeholder={tracker.ready ? props.placeholder : "Loading..."}
          disabled={props.controlsDisabled}
          autoComplete="off"
        />
      </StructuredDocumentField>
      {props.children}
    </StructuredDocumentFields>
  );
}
