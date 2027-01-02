import type { ReactNode } from "react";
import { classNames } from "../../../components/shared/classNames";
import { formatRowAttribution } from "../blame/rowAttribution";
import { DocumentRowDetail, type RowDetailField } from "../DocumentRowDetail";
import { useDocumentRowPlace } from "../DocumentRowPlace";
import type { TrackerReadRowProps } from "./TrackerDocument";
import {
  type TrackerDetailLabel,
  TrackerReadActions,
} from "./TrackerReadActions";
import { resolveTrackerRowWriter, type TrackerRow } from "./trackerRows";

interface TrackerReadCardCell {
  content?: ReactNode;
  label: string;
  text?: string;
  title?: string | undefined;
}

export function TrackerReadCard<Row extends TrackerRow>(
  params: TrackerReadRowProps<Row> & {
    cells: ReadonlyArray<TrackerReadCardCell>;
    className?: string | undefined;
    detailFields: ReadonlyArray<RowDetailField>;
    detailLabel: TrackerDetailLabel;
    /** What the details are headed by, when not by the row's number. */
    detailTitle?: string | undefined;
    notes?: string | undefined;
    /** What a row is called, as in "Reading". */
    rowLabel: string;
  },
) {
  const {
    cells,
    className,
    currentAuthorId,
    detailFields,
    detailLabel,
    index,
    notes,
    onEnterEdit,
    resolveRowWriter,
    row,
    rowLabel,
  } = params;
  const name = `${rowLabel} ${index + 1}`;
  const { openRow, openRowId } = useDocumentRowPlace();
  const updatedBy = resolveTrackerRowWriter(
    row.updatedByPeer,
    row.updatedBy,
    resolveRowWriter,
  );
  const attribution = formatRowAttribution({
    currentAuthorId,
    updatedAt: row.updatedAt,
    updatedBy,
  });
  const trimmedNotes = notes?.trim() ?? "";

  return (
    <>
      <div className={classNames("tracker-read-row", className)}>
        {cells.map((cell) => (
          <span className="tracker-read-cell" key={cell.label}>
            <strong>{cell.label}</strong>
            {cell.content ?? (
              <span className="tracker-read-value" title={cell.title}>
                {cell.text}
              </span>
            )}
          </span>
        ))}
        <span className="tracker-read-index">{index + 1}</span>
        <TrackerReadActions
          detailLabel={detailLabel}
          rowName={name}
          onEnterEdit={onEnterEdit}
          onOpenDetails={(opener) => openRow(row.id, opener)}
        />
        {trimmedNotes.length > 0 ? (
          <span className="tracker-read-notes" title={trimmedNotes}>
            {trimmedNotes}
          </span>
        ) : null}
        {attribution ? (
          <span className="tracker-read-attribution">{attribution}</span>
        ) : null}
      </div>
      {openRowId === row.id ? (
        <DocumentRowDetail
          createdAt={row.createdAt}
          createdBy={resolveTrackerRowWriter(
            row.createdByPeer,
            row.createdBy,
            resolveRowWriter,
          )}
          currentAuthorId={currentAuthorId}
          fields={detailFields}
          title={params.detailTitle ?? name}
          updatedAt={row.updatedAt}
          updatedBy={updatedBy}
          showFieldValues={detailLabel === "Details"}
        />
      ) : null}
    </>
  );
}
