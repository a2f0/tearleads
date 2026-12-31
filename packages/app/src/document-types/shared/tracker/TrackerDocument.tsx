import { Fragment, type ReactNode, useState } from "react";
import type { RowWriterResolver } from "../../../stores/documents/useDocumentRowWriters";
import { useStructuredDocumentEditAction } from "../structured/StructuredDocument";
import type { TrackerRow } from "./trackerRows";
import { type AddTrackerRow, useSavedTrackerRows } from "./useSavedTrackerRows";

interface TrackerRenderContext {
  controlsDisabled: boolean;
  onPendingChange: (pending: boolean) => void;
}

interface TrackerDocumentProps<Row extends TrackerRow, QuickEntry> {
  currentAuthorId?: string | null;
  disabled?: boolean | undefined;
  editingRowId?: string | null | undefined;
  editActionId: string;
  emptyLabel: string;
  graph?: ReactNode;
  isEditing?: boolean | undefined;
  listLabel: string;
  onAddRow: AddTrackerRow<QuickEntry>;
  onEnterEdit?: ((id: string) => void) | undefined;
  onToggleEditing: () => void;
  /**
   * The document's own fields in read mode, above the graph and entries. Edit
   * mode shows them through `renderEditFields`.
   */
  readSummary?: ReactNode;
  ready: boolean;
  renderEditRow: (
    row: Row,
    index: number,
    context: TrackerRenderContext & { onSave: () => void },
  ) => ReactNode;
  renderEditFields: (controlsDisabled: boolean) => ReactNode;
  renderQuickAdd: (
    context: TrackerRenderContext & {
      onAddRow: AddTrackerRow<QuickEntry>;
    },
  ) => ReactNode;
  renderReadRow: (
    row: Row,
    index: number,
    rows: ReadonlyArray<Row>,
    context: {
      currentAuthorId: string | null;
      onEnterEdit: () => void;
      resolveRowWriter?: RowWriterResolver | undefined;
    },
  ) => ReactNode;
  renderReadTable: (context: {
    currentAuthorId: string | null;
    onEnterEdit?: ((id: string) => void) | undefined;
    resolveRowWriter?: RowWriterResolver | undefined;
  }) => ReactNode;
  resolveRowWriter?: RowWriterResolver | undefined;
  rows: ReadonlyArray<Row>;
}

function TrackerEditFields<Row extends TrackerRow, QuickEntry>(
  params: Omit<
    TrackerDocumentProps<Row, QuickEntry>,
    "disabled" | "editActionId" | "isEditing" | "onToggleEditing" | "ready"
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
    renderEditRow,
    renderEditFields,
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
    <div className="tracker-document-fields">
      {renderEditFields(controlsDisabled)}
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
              ? renderReadRow(row, index, rows, {
                  currentAuthorId,
                  onEnterEdit: () => setRowSaved(row.id, false),
                  resolveRowWriter,
                })
              : renderEditRow(row, index, {
                  controlsDisabled,
                  onPendingChange,
                  onSave: () => setRowSaved(row.id, true),
                })}
          </Fragment>
        ))}
        <div className="tracker-entry-list-footer">{rows.length} entries</div>
      </section>
    </div>
  );
}

function TrackerReadFields<Row extends TrackerRow, QuickEntry>(
  params: Pick<
    TrackerDocumentProps<Row, QuickEntry>,
    | "graph"
    | "listLabel"
    | "onAddRow"
    | "onEnterEdit"
    | "readSummary"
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
    <div className="tracker-document-fields">
      {params.readSummary ?? null}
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
            })}
        <div className="tracker-entry-list-footer">{rows.length} entries</div>
      </section>
    </div>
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
    ready,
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

  if (!isEditing) {
    return (
      <TrackerReadFields
        controlsDisabled={controlsDisabled}
        currentAuthorId={currentAuthorId}
        entryPending={entryPending}
        graph={ready ? params.graph : null}
        listLabel={listLabel}
        onAddRow={onAddRow}
        onEnterEdit={onEnterEdit}
        onPendingChange={onPendingChange}
        readSummary={params.readSummary}
        renderQuickAdd={renderQuickAdd}
        renderReadTable={renderReadTable}
        resolveRowWriter={resolveRowWriter}
        rows={rows}
      />
    );
  }

  return (
    <TrackerEditFields
      key={editingRowId ?? "document"}
      {...params}
      controlsDisabled={controlsDisabled}
      editingRowId={editingRowId}
      emptyLabel={emptyLabel}
      entryPending={entryPending}
      listLabel={listLabel}
      onAddRow={onAddRow}
      onPendingChange={onPendingChange}
      renderQuickAdd={renderQuickAdd}
      rows={rows}
    />
  );
}
