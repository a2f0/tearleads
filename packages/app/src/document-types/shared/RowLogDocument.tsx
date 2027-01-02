import type {
  RowLogColumn,
  RowLogDefinition,
} from "@tearleads/app-domain/document-types/shared/rowLogModel";
import { type ReactNode, useCallback } from "react";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import {
  RowLogEditRow,
  type RowLogEntry,
  RowLogQuickAdd,
  RowLogSavedCard,
  rowLogDetailFields,
  toRowLogEntries,
} from "./RowLogControls";
import {
  TrackerDocument,
  type TrackerReadTableProps,
} from "./tracker/TrackerDocument";
import { TrackerIndexTable } from "./tracker/TrackerIndexTable";
import type { TrackerReadColumn } from "./tracker/TrackerReadTable";
import {
  type TrackerColumnContext,
  type TrackerIndexRow,
  toTrackerIndexRows,
  trackerOrdinalColumn,
  trackerUpdatedColumn,
} from "./tracker/trackerIndexColumns";
import {
  compareTrackerNumbers,
  compareTrackerText,
  TRACKER_ABSENT_VALUE,
} from "./tracker/trackerValues";
import {
  trackerFieldsState,
  type useTrackerDocument,
} from "./tracker/useTrackerDocument";
import "./RowLogDocument.css";

type RowLogTracker = ReturnType<typeof useTrackerDocument>;
type RowLogIndexRow = TrackerIndexRow<RowLogEntry>;

function compareColumn(
  column: RowLogColumn,
): ((left: RowLogIndexRow, right: RowLogIndexRow) => number) | undefined {
  const { sort } = column;
  if (!sort) return undefined;
  const compare =
    sort.by === "number" ? compareTrackerNumbers : compareTrackerText;
  return (left, right) =>
    compare(sort.value(left.entry.cells), sort.value(right.entry.cells));
}

function toTrackerColumn(
  column: RowLogColumn,
): TrackerReadColumn<RowLogIndexRow> {
  return {
    cell: (row) => {
      const text = column.text(row.entry.cells);
      return {
        text: text.length > 0 ? text : TRACKER_ABSENT_VALUE,
        unranked: text.length === 0,
        ...(text.length > 0 ? { title: text } : {}),
      };
    },
    compare: compareColumn(column),
    fold: column.fold,
    header: column.header,
    hideable: column.hideable,
    id: column.id,
    monospace: column.monospace,
    muted: column.muted,
    width: column.width,
  };
}

function RowLogReadTable({
  definition,
  ...table
}: TrackerReadTableProps<RowLogEntry> & { definition: RowLogDefinition }) {
  const getColumns = useCallback(
    (context: TrackerColumnContext) => [
      trackerOrdinalColumn<RowLogEntry>(`${definition.entryLabel} order`),
      ...definition.columns.map(toTrackerColumn),
      trackerUpdatedColumn<RowLogEntry>(context),
    ],
    [definition],
  );
  const detailFields = useCallback(
    (entry: RowLogEntry, resolveRowWriter?: RowWriterResolver | undefined) =>
      rowLogDetailFields(definition, entry, resolveRowWriter),
    [definition],
  );

  return (
    <TrackerIndexTable
      {...table}
      buildRows={toTrackerIndexRows}
      columnStorageKey={`${definition.storageKey}:hidden-columns:v1`}
      columnWidthsStorageKey={`${definition.storageKey}:column-widths`}
      detailFields={detailFields}
      detailLabel="Details"
      emptyLabel={definition.emptyLabel}
      getColumns={getColumns}
      listLabel={definition.listLabel}
      rowLabel={definition.entryLabel}
    />
  );
}

/**
 * A structured document whose body is its own fields plus a dated row log,
 * sharing one edit mode: the tracker shell's, so a row can be targeted for
 * editing from the read table.
 */
export function RowLogDocument(params: {
  definition: RowLogDefinition;
  editActionId: string;
  /** The document's own fields in read mode, shown above the log. */
  readSummary: ReactNode;
  /** The document's own fields in edit mode, shown above the log. */
  renderEditFields: (controlsDisabled: boolean) => ReactNode;
  tracker: RowLogTracker;
}) {
  const { definition, tracker } = params;
  const entries = toRowLogEntries(
    tracker.rows,
    tracker.readCell,
    definition.fields,
  );

  return (
    <TrackerDocument
      {...trackerFieldsState(tracker)}
      editActionId={params.editActionId}
      emptyLabel={definition.emptyLabel}
      listLabel={definition.listLabel}
      onAddRow={(cells: Readonly<Record<string, string>>) =>
        tracker.addRow(cells)
      }
      readSummary={params.readSummary}
      renderEditFields={params.renderEditFields}
      renderEditRow={(row) => (
        <RowLogEditRow {...row} definition={definition} />
      )}
      renderQuickAdd={(form) => (
        <RowLogQuickAdd {...form} definition={definition} entries={entries} />
      )}
      renderReadRow={(row) => (
        <RowLogSavedCard {...row} definition={definition} />
      )}
      renderReadTable={(table) => (
        <RowLogReadTable {...table} definition={definition} />
      )}
      rows={entries}
    />
  );
}
