import type { ReactNode } from "react";
import {
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  type MiniAppColumnMenuOption,
  type MiniAppCompactTableField,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import {
  formatMiniAppDate,
  formatMiniAppDateTime,
} from "../../../utils/formatMiniAppDate";
import {
  describePolicyChanges,
  getPolicyUserLabel,
  type PolicyHistoryNames,
  type PolicyHistoryRow,
} from "./policyHistoryEntries";
import {
  getPolicyMoreChangesLabel,
  POLICY_HISTORY_LABELS,
} from "./policyHistoryLabels";

export type PolicyHistoryColumnId = "change" | "signer" | "signed" | "version";

const POLICY_HISTORY_COLUMN_LABELS: Readonly<
  Record<PolicyHistoryColumnId, string>
> = {
  change: POLICY_HISTORY_LABELS.change,
  signed: POLICY_HISTORY_LABELS.date,
  signer: POLICY_HISTORY_LABELS.signedBy,
  version: POLICY_HISTORY_LABELS.version,
};

const POLICY_HISTORY_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<PolicyHistoryColumnId>
> = [
  { id: "signer", label: POLICY_HISTORY_COLUMN_LABELS.signer },
  { id: "signed", label: POLICY_HISTORY_COLUMN_LABELS.signed },
];

function policyHistoryColumn(
  id: PolicyHistoryColumnId,
  size: Pick<MiniAppTableColumn, "minWidth" | "width">,
) {
  const label = POLICY_HISTORY_COLUMN_LABELS[id];
  return { ...size, header: label, id, resizeLabel: label };
}

// What changed leads and takes the spare width; the reader can drag the edges
// between it and the sized columns, as in the list of a group's members. The
// date trails because it is wide enough to share its heading with the column
// menu.
const POLICY_HISTORY_TABLE_COLUMNS = [
  policyHistoryColumn("change", { minWidth: "10rem" }),
  policyHistoryColumn("signer", { width: "9rem" }),
  policyHistoryColumn("version", { width: "6rem" }),
  policyHistoryColumn("signed", { width: MINI_APP_TABLE_DATE_COLUMN_WIDTH }),
];

// A folded row has room for two short values under the change, so the version
// is left to the detail it titles.
const POLICY_HISTORY_COMPACT_PRIMARY_COLUMN_IDS: ReadonlyArray<PolicyHistoryColumnId> =
  ["change"];
const POLICY_HISTORY_COMPACT_SECONDARY_COLUMN_IDS: ReadonlyArray<PolicyHistoryColumnId> =
  ["signer", "signed"];

export const POLICY_HISTORY_TABLE_COLUMNS_CONFIG = {
  allColumnIds: POLICY_HISTORY_TABLE_COLUMNS.map((column) => column.id),
  columnLabels: POLICY_HISTORY_COLUMN_LABELS,
  compactPrimaryColumnIds: POLICY_HISTORY_COMPACT_PRIMARY_COLUMN_IDS,
  compactSecondaryColumnIds: POLICY_HISTORY_COMPACT_SECONDARY_COLUMN_IDS,
  dataColumns: POLICY_HISTORY_TABLE_COLUMNS,
  menuOptions: POLICY_HISTORY_COLUMN_MENU_OPTIONS,
  storageKey: "tearleads.org-manager.policy-history:hidden-columns",
  toggleableColumnIds: POLICY_HISTORY_COLUMN_MENU_OPTIONS.map(({ id }) => id),
};

export const POLICY_HISTORY_COLUMN_WIDTHS_STORAGE_KEY =
  "tearleads.org-manager.policy-history:column-widths";

interface PolicyHistoryCellParams {
  names: PolicyHistoryNames;
  row: PolicyHistoryRow;
}

/**
 * The first change, how many more the detail lists, and any notice that group
 * details are missing. The count sits outside the text that truncates; when
 * group details are missing beside named changes, the notice sits on its own
 * wrapping line below so neither squeezes out the other at narrow widths, and
 * the notice is never counted as a change.
 */
function PolicyChangeSummary({ names, row }: PolicyHistoryCellParams) {
  const { changes, notice, title } = describePolicyChanges(row, names);
  const summary = (
    <span
      className="org-manager-policy-summary"
      title={notice ? undefined : title}
    >
      <MiniAppTableText>{changes[0]}</MiniAppTableText>
      {changes.length > 1 ? (
        <MiniAppTableText
          className="org-manager-policy-summary-more"
          muted
          truncate={false}
        >
          {getPolicyMoreChangesLabel(changes.length - 1)}
        </MiniAppTableText>
      ) : null}
    </span>
  );
  if (!notice) {
    return summary;
  }
  return (
    <span className="org-manager-policy-summary-stack" title={title}>
      {summary}
      <MiniAppTableText
        className="org-manager-policy-summary-notice"
        muted
        truncate={false}
      >
        {notice}
      </MiniAppTableText>
    </span>
  );
}

export function renderPolicyHistoryCell(
  columnId: PolicyHistoryColumnId,
  params: PolicyHistoryCellParams,
): ReactNode {
  const { entry } = params.row;
  switch (columnId) {
    case "change":
      return (
        <MiniAppTableCell key="change">
          <PolicyChangeSummary {...params} />
        </MiniAppTableCell>
      );
    case "signer":
      return (
        <MiniAppTableCell key="signer">
          <MiniAppTableText title={entry.signerUserId}>
            {getPolicyUserLabel(entry.signerUserId, params.names)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "version":
      return (
        <MiniAppTableCell key="version">
          <MiniAppTableText title={entry.stateHash}>
            {entry.version}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "signed":
      return (
        <MiniAppTableCell key="signed">
          <MiniAppTableText title={entry.signedAt}>
            {formatMiniAppDateTime(entry.signedAt)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
  }
}

export function getPolicyHistoryCompactFields(
  params: PolicyHistoryCellParams,
  visibleColumnIds: ReadonlyArray<PolicyHistoryColumnId>,
): {
  primary: ReadonlyArray<MiniAppCompactTableField>;
  secondary: ReadonlyArray<MiniAppCompactTableField>;
} {
  const { entry } = params.row;
  const secondary = [
    {
      id: "signer" as const,
      label: POLICY_HISTORY_COLUMN_LABELS.signer,
      text: getPolicyUserLabel(entry.signerUserId, params.names),
      title: entry.signerUserId,
    },
    {
      id: "signed" as const,
      label: POLICY_HISTORY_COLUMN_LABELS.signed,
      text: formatMiniAppDate(entry.signedAt),
      title: entry.signedAt,
    },
  ];
  return {
    primary: [{ content: <PolicyChangeSummary {...params} />, id: "change" }],
    secondary: secondary.filter(({ id }) => visibleColumnIds.includes(id)),
  };
}
