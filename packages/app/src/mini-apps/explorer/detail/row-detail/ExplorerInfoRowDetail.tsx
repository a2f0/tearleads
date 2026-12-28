import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  MiniAppButton,
  MiniAppCopyValue,
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
  MiniAppTableActionButton,
  MiniAppTableText,
} from "../../../../components/mini-app/MiniAppTable";
import { useFocusOnMount } from "../../../../components/mini-app/useFocusOnMount";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import { useExplorerInfoNavigation } from "./ExplorerInfoNavigation";

const EMPTY_VALUE = "-";

export interface ExplorerInfoRowDetailField {
  /** An id or hash: shown whole, and tapped or clicked to copy. */
  copyable?: boolean | undefined;
  id: string;
  label: string;
  value: string | null | undefined;
}

/** Everything one Get Info table row holds, as its detail shows it. */
export interface ExplorerInfoRowDetail {
  /** Where the row leads, when it leads somewhere (an attachment's blob). */
  action?: { label: string; run: () => void } | undefined;
  fields: ReadonlyArray<ExplorerInfoRowDetailField>;
  title: string;
}

/** How one row opens its detail. */
export interface ExplorerInfoRowDetailOpeners {
  /** Whether the reader comes back from this row, whose button takes focus. */
  focusOnReturn: boolean;
  /** For the row's button, which a keyboard or screen reader activates. */
  openFromControl: () => void;
  /** For a click anywhere on the row; ignored when it ends a text selection. */
  openFromRow: () => void;
}

/** A timestamp as its row shows it, then exactly as recorded. */
export function formatExplorerInfoRowDetailTime(
  value: string | null | undefined,
): string | null {
  return value ? `${formatMiniAppDateTime(value)} (${value})` : null;
}

function ExplorerInfoRowDetailSection(params: {
  detail: ExplorerInfoRowDetail;
  /** Take focus, and with it the scroll position, from the row left behind. */
  focusOnOpen: boolean;
}) {
  const { action, fields, title } = params.detail;
  const titleId = useId();
  const titleRef = useFocusOnMount<HTMLSpanElement>(params.focusOnOpen);

  return (
    <MiniAppInfoSection
      aria-labelledby={titleId}
      heading={
        <span id={titleId} ref={titleRef} tabIndex={-1}>
          {title}
        </span>
      }
    >
      <MiniAppKeyValueList>
        {fields.map((field) => (
          <MiniAppKeyValueRow key={field.id} label={field.label}>
            {field.copyable ? (
              <MiniAppCopyValue
                display={field.value || EMPTY_VALUE}
                label={field.label}
                value={field.value}
              />
            ) : (
              field.value || EMPTY_VALUE
            )}
          </MiniAppKeyValueRow>
        ))}
      </MiniAppKeyValueList>
      {action ? (
        <MiniAppButton
          className="explorer-info-inline-action"
          onClick={action.run}
        >
          {action.label}
        </MiniAppButton>
      ) : null}
    </MiniAppInfoSection>
  );
}

/**
 * A drag that selected a cell's text ends in a click on the row. That click
 * belongs to the selection, not to the row's detail.
 */
function hasTextSelection(): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed;
}

/** The row last opened here, not by a link, until the reader is back from it. */
function useVisitedRowKey(openKey: string | null) {
  const [visitedKey, setVisitedKey] = useState<string | null>(null);
  const previousOpenKeyRef = useRef(openKey);
  // Runs after the table's own effects, so the row has taken focus by then.
  useEffect(() => {
    if (previousOpenKeyRef.current !== null && openKey === null) {
      setVisitedKey(null);
    }
    previousOpenKeyRef.current = openKey;
  }, [openKey]);
  return [visitedKey, setVisitedKey] as const;
}

/** Says that no list here holds the row the route names, or none does yet. */
export function ExplorerInfoUnlistedRow() {
  const { place } = useExplorerInfoNavigation();
  return place.rowKey === null ? null : (
    <MiniAppStatus>{EXPLORER_LABELS.infoRowDetailNotLoaded}</MiniAppStatus>
  );
}

/**
 * The open row of a Get Info table, which the route names: a folded phone row
 * truncates or drops values the wide columns show, and both leave full ids in
 * tooltips a touch screen never shows. Opening a row shows its fields as a
 * key/value list, where nothing is truncated and ids copy. A section renders
 * `openRow` in its own place while there is one.
 *
 * The row is read from the current `rows`, so its detail follows a row that
 * refreshes underneath it. Once all rows are loaded and it is not among them,
 * the route goes back to the table; until then `openRowStatus` says so.
 */
export function useExplorerInfoRowDetail<TRow>(params: {
  allRowsLoaded: boolean;
  getDetail: (row: TRow) => ExplorerInfoRowDetail;
  getKey: (row: TRow) => string;
  rows: ReadonlyArray<TRow>;
}): {
  getRowDetailOpeners: (row: TRow) => ExplorerInfoRowDetailOpeners;
  openRow: ReactNode;
  openRowStatus: ReactNode;
} {
  const { allRowsLoaded, getDetail, getKey, rows } = params;
  const { closeInfoRow, openInfoRow, place } = useExplorerInfoNavigation();
  const { rowKey } = place;
  const [visitedKey, setVisitedKey] = useVisitedRowKey(rowKey);
  const openRow =
    rowKey === null ? undefined : rows.find((row) => getKey(row) === rowKey);
  const missing = rowKey !== null && openRow === undefined;
  const gone = missing && allRowsLoaded;

  useEffect(() => {
    if (gone) {
      closeInfoRow();
    }
  }, [closeInfoRow, gone]);

  const open = (row: TRow) => {
    const key = getKey(row);
    setVisitedKey(key);
    openInfoRow(key);
  };

  return {
    getRowDetailOpeners: (row) => ({
      focusOnReturn: visitedKey === getKey(row),
      openFromControl: () => open(row),
      openFromRow: () => {
        if (!hasTextSelection()) {
          open(row);
        }
      },
    }),
    openRow:
      openRow === undefined ? null : (
        <ExplorerInfoRowDetailSection
          detail={getDetail(openRow)}
          focusOnOpen={visitedKey === rowKey}
          key={rowKey}
        />
      ),
    openRowStatus: missing && !gone ? <ExplorerInfoUnlistedRow /> : null,
  };
}

/**
 * The row's leading value as the control that opens its detail. The row takes
 * the same action for a pointer anywhere on it; this is the focusable, named
 * control a keyboard or screen reader reaches.
 */
export function ExplorerInfoRowDetailButton(params: {
  openers: ExplorerInfoRowDetailOpeners;
  text: string;
  title?: string | undefined;
}) {
  const buttonRef = useFocusOnMount<HTMLButtonElement>(
    params.openers.focusOnReturn,
  );
  return (
    <MiniAppTableActionButton
      onClick={params.openers.openFromControl}
      ref={buttonRef}
    >
      <MiniAppTableText title={params.title}>{params.text}</MiniAppTableText>
    </MiniAppTableActionButton>
  );
}
