import { useMemo } from "react";
import type { RowWriterResolver } from "../../../stores/documents/useDocumentRowWriters";
import { DocumentRowDetail, type RowDetailField } from "../DocumentRowDetail";
import { useDocumentRowPlace } from "../DocumentRowPlace";
import type { TrackerReadTableProps } from "./TrackerDocument";
import {
  type TrackerDetailLabel,
  TrackerReadActions,
} from "./TrackerReadActions";
import { type TrackerReadColumn, TrackerReadTable } from "./TrackerReadTable";
import type {
  TrackerColumnContext,
  TrackerIndexRow,
} from "./trackerIndexColumns";
import { resolveTrackerRowWriter, type TrackerRow } from "./trackerRows";

/**
 * The index view of a tracker: every row of the document as one row of a single
 * sortable table.
 *
 * The details are rendered beside the table rather than inside a row, because
 * the table frame is a scroll container *and* a containing block: an absolutely
 * positioned backdrop mounted inside it would be clipped to the frame and
 * scroll away with the rows.
 */
export function TrackerIndexTable<
  Row extends TrackerRow,
  IndexRow extends TrackerIndexRow<Row>,
>(
  params: TrackerReadTableProps<Row> & {
    buildRows: (rows: ReadonlyArray<Row>) => ReadonlyArray<IndexRow>;
    columnStorageKey: string;
    columnWidthsStorageKey: string;
    detailFields: (
      row: Row,
      resolveRowWriter?: RowWriterResolver | undefined,
    ) => ReadonlyArray<RowDetailField>;
    detailLabel: TrackerDetailLabel;
    /** What a row's details are headed by, when not by its number. */
    detailTitle?: ((row: IndexRow) => string) | undefined;
    emptyLabel: string;
    getColumns: (
      context: TrackerColumnContext,
    ) => ReadonlyArray<TrackerReadColumn<IndexRow>>;
    /** What the rows are called together, as in "Readings". */
    listLabel: string;
    /** What one row is called, as in "Reading". */
    rowLabel: string;
  },
) {
  const {
    buildRows,
    currentAuthorId,
    detailLabel,
    getColumns,
    listLabel,
    onEnterEdit,
    resolveRowWriter,
  } = params;
  const rowName = (row: IndexRow) => `${params.rowLabel} ${row.index + 1}`;
  const detailTitle = params.detailTitle ?? rowName;
  const { openRow, openRowId } = useDocumentRowPlace();
  const rows = useMemo(() => buildRows(params.rows), [buildRows, params.rows]);
  const columns = useMemo(
    () => getColumns({ currentAuthorId, resolveRowWriter }),
    [currentAuthorId, getColumns, resolveRowWriter],
  );
  const detailRow = rows.find((row) => row.entry.id === openRowId) ?? null;

  return (
    <>
      <TrackerReadTable
        actionsLabel="Actions"
        ariaLabel={listLabel}
        columns={columns}
        columnStorageKey={params.columnStorageKey}
        columnWidthsStorageKey={params.columnWidthsStorageKey}
        defaultSortColumnId="ordinal"
        emptyLabel={params.emptyLabel}
        renderActions={(row) => (
          <TrackerReadActions
            detailLabel={detailLabel}
            onEnterEdit={
              onEnterEdit ? () => onEnterEdit(row.entry.id) : undefined
            }
            onOpenDetails={(opener) => openRow(row.entry.id, opener)}
            rowName={rowName(row)}
          />
        )}
        rowKey={(row) => row.entry.id}
        rows={rows}
        sortMenuLabel={`Sort ${listLabel.toLowerCase()}`}
      />
      {detailRow ? (
        <DocumentRowDetail
          createdAt={detailRow.entry.createdAt}
          createdBy={resolveTrackerRowWriter(
            detailRow.entry.createdByPeer,
            detailRow.entry.createdBy,
            resolveRowWriter,
          )}
          currentAuthorId={currentAuthorId}
          fields={[...params.detailFields(detailRow.entry, resolveRowWriter)]}
          title={detailTitle(detailRow)}
          updatedAt={detailRow.entry.updatedAt}
          updatedBy={resolveTrackerRowWriter(
            detailRow.entry.updatedByPeer,
            detailRow.entry.updatedBy,
            resolveRowWriter,
          )}
          showFieldValues={detailLabel === "Details"}
        />
      ) : null}
    </>
  );
}
