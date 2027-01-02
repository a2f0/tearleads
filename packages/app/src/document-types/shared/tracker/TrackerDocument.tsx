import { Fragment, type ReactNode, useState } from "react";
import type { RowWriterResolver } from "../../../stores/documents/useDocumentRowWriters";
import { useStructuredDocumentEditAction } from "../structured/StructuredDocument";
import type { TrackerRow } from "./trackerRows";
import { type AddTrackerRow, useSavedTrackerRows } from "./useSavedTrackerRows";

/** The form that adds a row. */
export interface TrackerQuickAddProps<QuickEntry> {
  controlsDisabled: boolean;
  onAddRow: AddTrackerRow<QuickEntry>;
  onPendingChange: (pending: boolean) => void;
}

/** One row being edited. `Field` names the cells its inputs write. */
export interface TrackerEditRowProps<Row, Field extends string = string> {
  controlsDisabled: boolean;
  index: number;
  onRemove: () => void;
  onSave: () => void;
  onUpdate: (field: Field, value: string) => void;
  row: Row;
}

/** One saved row while the document is being edited. */
export interface TrackerReadRowProps<Row> {
  currentAuthorId: string | null;
  index: number;
  onEnterEdit?: (() => void) | undefined;
  /** The row before this one in the document. */
  previous?: Row | undefined;
  resolveRowWriter?: RowWriterResolver | undefined;
  row: Row;
}

/** Every row of a document that is not being edited. */
export interface TrackerReadTableProps<Row> {
  currentAuthorId: string | null;
  onEnterEdit?: ((id: string) => void) | undefined;
  resolveRowWriter?: RowWriterResolver | undefined;
  rows: ReadonlyArray<Row>;
}

/** What a tracker shows, and where its edits go. */
export interface TrackerFieldsProps<Row extends TrackerRow, QuickEntry> {
  currentAuthorId?: string | null;
  disabled?: boolean | undefined;
  editingRowId?: string | null | undefined;
  isEditing?: boolean | undefined;
  onAddRow: AddTrackerRow<QuickEntry>;
  onEnterEdit?: ((id: string) => void) | undefined;
  onRemoveRow: (id: string) => void;
  onToggleEditing: () => void;
  onUpdateRow: (id: string, field: string, value: string) => void;
  ready: boolean;
  resolveRowWriter?: RowWriterResolver | undefined;
  rows: ReadonlyArray<Row>;
}

interface TrackerDocumentProps<Row extends TrackerRow, QuickEntry>
  extends TrackerFieldsProps<Row, QuickEntry> {
  editActionId: string;
  emptyLabel: string;
  graph?: ReactNode;
  listLabel: string;
  /**
   * The document's own fields, mounted in one persistent slot across read and
   * edit transitions so stateful leading media (such as a vehicle avatar) never
   * remounts when toggling edit mode.
   */
  renderDocumentFields?: (state: {
    controlsDisabled: boolean;
    isEditing: boolean;
  }) => ReactNode;
  /**
   * The document's own fields in read mode, above the graph and entries. Edit
   * mode shows them through `renderEditFields`.
   */
  readSummary?: ReactNode;
  renderEditFields?: (controlsDisabled: boolean) => ReactNode;
  renderEditRow: (props: TrackerEditRowProps<Row>) => ReactNode;
  renderQuickAdd: (props: TrackerQuickAddProps<QuickEntry>) => ReactNode;
  renderReadRow: (props: TrackerReadRowProps<Row>) => ReactNode;
  renderReadTable: (props: TrackerReadTableProps<Row>) => ReactNode;
}

function TrackerEditEntryList<Row extends TrackerRow, QuickEntry>(
  params: Omit<
    TrackerDocumentProps<Row, QuickEntry>,
    | "disabled"
    | "editActionId"
    | "isEditing"
    | "onToggleEditing"
    | "readSummary"
    | "ready"
    | "renderDocumentFields"
    | "renderEditFields"
  > & {
    controlsDisabled: boolean;
    editingRowId: string | null;
    entryPending: boolean;
    onPendingChange: (pending: boolean) => void;
  },
) {
  const {
    controlsDisabled,
    currentAuthorId = null,
    editingRowId,
    emptyLabel,
    entryPending,
    listLabel,
    onAddRow,
    onPendingChange,
    onRemoveRow,
    onUpdateRow,
    renderEditRow,
    renderQuickAdd,
    renderReadRow,
    resolveRowWriter,
    rows,
  } = params;
  const { isRowSaved, saveAddedRow, setRowSaved } = useSavedTrackerRows(
    rows,
    editingRowId,
  );

  return (
    <section className="tracker-entry-list">
      <strong>{listLabel}</strong>
      {renderQuickAdd({
        controlsDisabled,
        onAddRow: (entry) => {
          const addedRow = onAddRow(entry);
          void saveAddedRow(addedRow);
          return addedRow;
        },
        onPendingChange,
      })}
      {rows.length === 0 && !entryPending ? (
        <div className="tracker-empty-state">{emptyLabel}</div>
      ) : null}
      {rows.map((row, index) => (
        <Fragment key={row.id}>
          {isRowSaved(row.id)
            ? renderReadRow({
                currentAuthorId,
                index,
                onEnterEdit: () => setRowSaved(row.id, false),
                previous: rows[index - 1],
                resolveRowWriter,
                row,
              })
            : renderEditRow({
                controlsDisabled,
                index,
                onRemove: () => onRemoveRow(row.id),
                onSave: () => setRowSaved(row.id, true),
                onUpdate: (field, value) => onUpdateRow(row.id, field, value),
                row,
              })}
        </Fragment>
      ))}
      <div className="tracker-entry-list-footer">{rows.length} entries</div>
    </section>
  );
}

function TrackerReadEntryList<Row extends TrackerRow, QuickEntry>(
  params: Pick<
    TrackerDocumentProps<Row, QuickEntry>,
    | "graph"
    | "listLabel"
    | "onAddRow"
    | "onEnterEdit"
    | "renderQuickAdd"
    | "renderReadTable"
    | "resolveRowWriter"
    | "rows"
  > & {
    controlsDisabled: boolean;
    currentAuthorId: string | null;
    entryPending: boolean;
    onPendingChange: (pending: boolean) => void;
  },
) {
  const {
    controlsDisabled,
    currentAuthorId,
    entryPending,
    listLabel,
    onAddRow,
    onEnterEdit,
    onPendingChange,
    renderQuickAdd,
    renderReadTable,
    resolveRowWriter,
    rows,
  } = params;
  return (
    <>
      {params.graph}
      <section className="tracker-entry-list">
        <strong>{listLabel}</strong>
        {onEnterEdit
          ? renderQuickAdd({
              controlsDisabled,
              onAddRow,
              onPendingChange,
            })
          : null}
        {rows.length === 0 && entryPending
          ? null
          : renderReadTable({
              currentAuthorId,
              onEnterEdit: entryPending ? undefined : onEnterEdit,
              resolveRowWriter,
              rows,
            })}
        <div className="tracker-entry-list-footer">{rows.length} entries</div>
      </section>
    </>
  );
}

/** Shared read/edit shell for repeated-row tracker documents. */
export function TrackerDocument<Row extends TrackerRow, QuickEntry>(
  params: TrackerDocumentProps<Row, QuickEntry>,
) {
  const {
    currentAuthorId = null,
    disabled = false,
    editingRowId = null,
    editActionId,
    emptyLabel,
    isEditing = true,
    listLabel,
    onAddRow,
    onEnterEdit,
    onToggleEditing,
    readSummary,
    ready,
    renderDocumentFields,
    renderEditFields,
    renderQuickAdd,
    renderReadTable,
    resolveRowWriter,
    rows,
  } = params;
  const controlsDisabled = disabled || !ready;
  const [entryPending, onPendingChange] = useState(false);
  useStructuredDocumentEditAction({
    disabled: controlsDisabled || entryPending,
    editingLabel: "Save",
    id: editActionId,
    isEditing,
    onToggleEditing,
  });

  const documentFields = renderDocumentFields
    ? renderDocumentFields({ controlsDisabled, isEditing })
    : isEditing
      ? (renderEditFields?.(controlsDisabled) ?? null)
      : (readSummary ?? null);

  return (
    <div className="tracker-document-fields">
      {documentFields}
      {isEditing ? (
        <TrackerEditEntryList
          key={editingRowId ?? "document"}
          controlsDisabled={controlsDisabled}
          currentAuthorId={currentAuthorId}
          editingRowId={editingRowId}
          emptyLabel={emptyLabel}
          entryPending={entryPending}
          listLabel={listLabel}
          onAddRow={onAddRow}
          onEnterEdit={onEnterEdit}
          onPendingChange={onPendingChange}
          onRemoveRow={params.onRemoveRow}
          onUpdateRow={params.onUpdateRow}
          renderEditRow={params.renderEditRow}
          renderQuickAdd={renderQuickAdd}
          renderReadRow={params.renderReadRow}
          renderReadTable={renderReadTable}
          resolveRowWriter={resolveRowWriter}
          rows={rows}
        />
      ) : (
        <TrackerReadEntryList
          controlsDisabled={controlsDisabled}
          currentAuthorId={currentAuthorId}
          entryPending={entryPending}
          graph={ready ? params.graph : null}
          listLabel={listLabel}
          onAddRow={onAddRow}
          onEnterEdit={onEnterEdit}
          onPendingChange={onPendingChange}
          renderQuickAdd={renderQuickAdd}
          renderReadTable={renderReadTable}
          resolveRowWriter={resolveRowWriter}
          rows={rows}
        />
      )}
    </div>
  );
}
