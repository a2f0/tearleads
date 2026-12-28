import { useEffect, useRef } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppCompactTableCell,
  MiniAppTable,
  MiniAppTableFrame,
  MiniAppTableRow,
  useMiniAppColumnWidths,
  useMiniAppCompactTableFrame,
} from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import { ORG_MANAGER_LABELS } from "../labels";
import { useOrgManagerTableColumns } from "../orgManagerTableColumns";
import {
  getPolicyHistoryCompactFields,
  POLICY_HISTORY_COLUMN_WIDTHS_STORAGE_KEY,
  POLICY_HISTORY_TABLE_COLUMNS_CONFIG,
  type PolicyHistoryColumnId,
  renderPolicyHistoryCell,
} from "./policyHistoryColumns";
import type {
  PolicyHistoryNames,
  PolicyHistoryRow,
} from "./policyHistoryEntries";

function getRowKey({ entry }: PolicyHistoryRow): string {
  return entry.stateHash;
}

function PolicyHistoryTableRow({
  compact,
  keyboardProps,
  names,
  onOpen,
  row,
  visibleColumnIds,
}: {
  compact: boolean;
  keyboardProps: KeyboardRovingItemProps;
  names: PolicyHistoryNames;
  onOpen: () => void;
  row: PolicyHistoryRow;
  visibleColumnIds: ReadonlyArray<PolicyHistoryColumnId>;
}) {
  const params = { names, row };
  return (
    <MiniAppTableRow
      {...keyboardProps}
      className="org-manager-policy-history-row"
      interactive
      onClick={onOpen}
    >
      {compact ? (
        <MiniAppCompactTableCell
          {...getPolicyHistoryCompactFields(params, visibleColumnIds)}
        />
      ) : (
        visibleColumnIds.map((columnId) =>
          renderPolicyHistoryCell(columnId, params),
        )
      )}
    </MiniAppTableRow>
  );
}

/**
 * Every loaded version, newest first, one line each. It draws all of them and
 * scrolls with its page instead of in a box of its own, so the older versions a
 * reader asks for appear where they pressed the button.
 */
export function PolicyHistoryTable({
  focusOnOpen,
  names,
  onOpen,
  rows,
}: {
  /** The version a reader comes back from, whose row takes focus again. */
  focusOnOpen: string | null;
  names: PolicyHistoryNames;
  onOpen: (stateHash: string) => void;
  rows: ReadonlyArray<PolicyHistoryRow>;
}) {
  const { compact, frameRef, rowHeight } = useMiniAppCompactTableFrame();
  const keyboard = useKeyboardListNavigation({
    getItemKey: getRowKey,
    items: rows,
    primary: true,
    rowHeight,
  });
  const { focusKey } = keyboard;
  const returnKeyRef = useRef(focusOnOpen);
  useEffect(() => {
    const returnKey = returnKeyRef.current;
    returnKeyRef.current = null;
    if (returnKey !== null) {
      focusKey(returnKey);
    }
  }, [focusKey]);
  const { columns, visibleColumnIds } = useOrgManagerTableColumns(
    POLICY_HISTORY_TABLE_COLUMNS_CONFIG,
    { compact },
  );
  const columnWidths = useMiniAppColumnWidths(
    POLICY_HISTORY_COLUMN_WIDTHS_STORAGE_KEY,
  );

  return (
    <MiniAppTableFrame
      className={classNames(
        "mini-app-table-frame--compact",
        compact && "mini-app-table-frame--two-line",
      )}
      ref={frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={ORG_MANAGER_LABELS.policyHistory}
        columnWidths={compact ? undefined : columnWidths}
        columns={columns}
        ref={keyboard.setContainerNode}
      >
        {rows.map((row, index) => {
          const key = getRowKey(row);
          const open = () => onOpen(key);
          return (
            <PolicyHistoryTableRow
              compact={compact}
              key={key}
              keyboardProps={keyboard.getItemProps({
                index,
                key,
                onActivate: open,
              })}
              names={names}
              onOpen={open}
              row={row}
              visibleColumnIds={visibleColumnIds}
            />
          );
        })}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
