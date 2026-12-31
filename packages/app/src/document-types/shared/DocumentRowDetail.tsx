import { useEffect, useId, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { MiniAppInfoSection } from "../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../components/mini-app/MiniAppTable";
import { useMiniAppDetailBackAction } from "../../components/mini-app/useMiniAppDetailBackAction";
import type { RowWriter } from "../../stores/documents/useDocumentRowWriters";
import { formatRowByline, formatWriterLabel } from "./blame/rowAttribution";
import { useDocumentRowPlace } from "./DocumentRowPlace";
import "./DocumentRowDetail.css";

const ROW_DETAIL_EMPTY_VALUE = "None";

export interface RowDetailField {
  label: string;
  value: string;
  // The verified writer (userId) of this cell's current value, or null when the
  // cell's editor could not be resolved (e.g. attribution not yet synced).
  writerUserId: string | null;
}

function DocumentRowDetailFieldRow(params: {
  currentAuthorId: string | null;
  field: RowDetailField;
  showFieldValues: boolean;
}) {
  const { currentAuthorId, field, showFieldValues } = params;
  const writer = formatWriterLabel(field.writerUserId, currentAuthorId);
  const attribution = writer ? `set by ${writer}` : null;
  return (
    <MiniAppKeyValueRow label={field.label}>
      {showFieldValues ? (
        <span className="document-row-detail-value">
          {field.value.trim().length > 0 ? field.value : ROW_DETAIL_EMPTY_VALUE}
        </span>
      ) : null}
      {showFieldValues ? (
        attribution ? (
          <span className="document-row-detail-writer">{attribution}</span>
        ) : null
      ) : (
        <span className="document-row-detail-writer document-row-detail-writer-solo">
          {attribution ?? "Unknown"}
        </span>
      )}
    </MiniAppKeyValueRow>
  );
}

interface DocumentRowDetailProps {
  title: string;
  fields: ReadonlyArray<RowDetailField>;
  createdAt: string;
  createdBy: RowWriter;
  updatedAt: string;
  updatedBy: RowWriter;
  currentAuthorId: string | null;
  showFieldValues?: boolean;
}

// Takes focus from the row's button, unless a link opened the row, and gives
// it back when the document is on screen again.
function useRowDetailFocus() {
  const { openRowId, openerRef, setRowShown } = useDocumentRowPlace();
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const opener =
      openerRef.current?.rowId === openRowId ? openerRef.current.element : null;
    setRowShown(true);
    if (opener) {
      titleRef.current?.focus();
    }
    return () => {
      setRowShown(false);
      opener?.focus();
    };
  }, [openRowId, openerRef, setRowShown]);
  return titleRef;
}

function useRowDetailBackAction() {
  const { backLabel, closeRow } = useDocumentRowPlace();
  useMiniAppDetailBackAction(
    useMemo(
      () =>
        backLabel
          ? { label: backLabel, onBack: closeRow, priority: 200 }
          : null,
      [backLabel, closeRow],
    ),
  );
}

function DocumentRowDetailContent(params: DocumentRowDetailProps) {
  const { currentAuthorId, fields, showFieldValues = true, title } = params;
  const titleId = useId();
  const titleRef = useRowDetailFocus();
  useRowDetailBackAction();
  const created = formatRowByline({
    at: params.createdAt,
    by: params.createdBy,
    currentAuthorId,
  });
  const updated = formatRowByline({
    at: params.updatedAt,
    by: params.updatedBy,
    currentAuthorId,
  });

  return (
    <section aria-labelledby={titleId} className="document-row-detail">
      <h2
        className="document-row-detail-title"
        id={titleId}
        ref={titleRef}
        tabIndex={-1}
      >
        {title}
      </h2>
      <MiniAppInfoSection heading="Fields">
        <MiniAppKeyValueList>
          {fields.map((field) => (
            <DocumentRowDetailFieldRow
              currentAuthorId={currentAuthorId}
              field={field}
              key={field.label}
              showFieldValues={showFieldValues}
            />
          ))}
        </MiniAppKeyValueList>
      </MiniAppInfoSection>
      {created || updated ? (
        <MiniAppInfoSection heading="History">
          <MiniAppKeyValueList>
            {created ? (
              <MiniAppKeyValueRow label="Created">{created}</MiniAppKeyValueRow>
            ) : null}
            {updated ? (
              <MiniAppKeyValueRow label="Updated">{updated}</MiniAppKeyValueRow>
            ) : null}
          </MiniAppKeyValueList>
        </MiniAppInfoSection>
      ) : null}
    </section>
  );
}

// A read-only, per-row drill-down — the document Get Info panel scoped to one
// row — in the document's place (see `DocumentRowPlace`). Lists each field's
// value with its verified last editor when known, plus the row's
// created/updated history. Presentational: the caller resolves writers (via
// the row-writer resolver) and passes labels/values in, so both document types
// with different field sets reuse it.
//
// Pass `showFieldValues={false}` to render a pure attribution view — each field
// shows only its last editor, not the value (e.g. a "who set what" drill-down).
export function DocumentRowDetail(params: DocumentRowDetailProps) {
  const { slot } = useDocumentRowPlace();
  return slot
    ? createPortal(<DocumentRowDetailContent {...params} />, slot)
    : null;
}
