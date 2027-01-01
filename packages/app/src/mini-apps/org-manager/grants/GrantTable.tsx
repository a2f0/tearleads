import type { MouseEvent, ReactNode } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  type MiniAppColumnMenuOption,
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppRowActionsCell,
  MiniAppTable,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppCompactTableRows,
} from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableRows,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import {
  getAccessLabel,
  getContainerDisplayLabel,
  getContainerDisplayTitle,
  getGrantPrincipalLabel,
} from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { useOrgManagerTableColumns } from "../orgManagerTableColumns";
import type { OrgManagerGrantRouteRef } from "../routes";
import type { NamedGrant } from "./namedGrants";

type GrantTableColumnId =
  "principal" | "container" | "access" | "updated" | "action";
type GrantDataColumnId = Exclude<GrantTableColumnId, "action">;

// The data columns without the trailing inline "action" (Revoke) column, used
// when the touch kebab replaces it.
const GRANT_DATA_COLUMN_IDS: ReadonlyArray<GrantDataColumnId> = [
  "principal",
  "container",
  "access",
  "updated",
];
const GRANT_COMPACT_PRIMARY_COLUMN_IDS: ReadonlyArray<GrantDataColumnId> = [
  "principal",
  "container",
];
const GRANT_SUBJECT_COMPACT_PRIMARY_COLUMN_IDS: ReadonlyArray<GrantDataColumnId> =
  ["container"];
const GRANT_COMPACT_SECONDARY_COLUMN_IDS: ReadonlyArray<GrantDataColumnId> = [
  "access",
  "updated",
];
const GRANT_TOGGLEABLE_COLUMN_IDS: ReadonlyArray<GrantTableColumnId> = [
  "container",
  "access",
  "updated",
];
const GRANT_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<GrantTableColumnId>
> = [
  { id: "container", label: ORG_MANAGER_LABELS.container },
  { id: "access", label: ORG_MANAGER_LABELS.access },
  { id: "updated", label: ORG_MANAGER_LABELS.updated },
];

const GRANT_DATA_TABLE_COLUMNS = [
  {
    id: "principal",
    header: ORG_MANAGER_LABELS.principal,
    width: "34%",
  },
  {
    id: "container",
    header: ORG_MANAGER_LABELS.container,
    width: "34%",
  },
  {
    id: "access",
    header: ORG_MANAGER_LABELS.access,
    width: "7rem",
  },
  {
    id: "updated",
    header: ORG_MANAGER_LABELS.updated,
    width: "8rem",
  },
] satisfies ReadonlyArray<MiniAppTableColumn & { id: GrantDataColumnId }>;

const GRANT_COLUMN_LABELS: Readonly<Record<GrantTableColumnId, string>> = {
  access: ORG_MANAGER_LABELS.access,
  action: ORG_MANAGER_LABELS.action,
  container: ORG_MANAGER_LABELS.container,
  principal: ORG_MANAGER_LABELS.principal,
  updated: ORG_MANAGER_LABELS.updated,
};

const GRANT_TABLE_COLUMNS_CONFIG = {
  // The inline Revoke column trails the data columns whenever the touch kebab
  // does not replace it.
  actionColumn: {
    id: "action",
    header: ORG_MANAGER_LABELS.action,
    width: "6rem",
  } satisfies MiniAppTableColumn & { id: GrantTableColumnId },
  allColumnIds: GRANT_DATA_COLUMN_IDS,
  columnLabels: GRANT_COLUMN_LABELS,
  compactPrimaryColumnIds: GRANT_COMPACT_PRIMARY_COLUMN_IDS,
  compactSecondaryColumnIds: GRANT_COMPACT_SECONDARY_COLUMN_IDS,
  dataColumns: GRANT_DATA_TABLE_COLUMNS,
  menuOptions: GRANT_COLUMN_MENU_OPTIONS,
  storageKey: "tearleads.org-manager.grants:hidden-columns",
  toggleableColumnIds: GRANT_TOGGLEABLE_COLUMN_IDS,
};

const GRANT_SUBJECT_TABLE_COLUMNS_CONFIG = {
  ...GRANT_TABLE_COLUMNS_CONFIG,
  allColumnIds: GRANT_DATA_COLUMN_IDS.filter((id) => id !== "principal"),
  compactPrimaryColumnIds: GRANT_SUBJECT_COMPACT_PRIMARY_COLUMN_IDS,
  dataColumns: GRANT_DATA_TABLE_COLUMNS.filter(
    (column) => column.id !== "principal",
  ).map((column) =>
    column.id === "container" ? { ...column, width: "42%" } : column,
  ),
  menuOptions: GRANT_COLUMN_MENU_OPTIONS.filter(
    (option) => option.id !== "container",
  ),
  storageKey: "tearleads.org-manager.principal-grants:hidden-columns",
  toggleableColumnIds: GRANT_TOGGLEABLE_COLUMN_IDS.filter(
    (id) => id !== "container",
  ),
};

function renderGrantCell(
  columnId: GrantTableColumnId,
  params: {
    canRevokeGrant: boolean;
    grant: NamedGrant;
    mutating: boolean;
    revokeGrant: (grant: NamedGrant) => void;
  },
): ReactNode {
  const { canRevokeGrant, grant, mutating, revokeGrant } = params;
  switch (columnId) {
    case "principal":
      return (
        <MiniAppTableCell key="principal">
          <MiniAppTableText title={grant.subjectId}>
            {getGrantPrincipalLabel(grant)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "container":
      return (
        <MiniAppTableCell key="container">
          <MiniAppTableText title={getContainerDisplayTitle(grant)}>
            {getContainerDisplayLabel(grant)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "access":
      return (
        <MiniAppTableCell key="access">
          <MiniAppTableText>
            {getAccessLabel(grant.accessLevel)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "updated":
      return (
        <MiniAppTableCell key="updated">
          <MiniAppTableText title={grant.updatedAt}>
            {formatMiniAppDate(grant.updatedAt)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "action":
      return (
        <MiniAppTableCell key="action">
          {grant.isBuiltin ? (
            <MiniAppTableText>{ORG_MANAGER_LABELS.builtIn}</MiniAppTableText>
          ) : (
            <MiniAppButton
              block
              disabled={!canRevokeGrant || mutating}
              onClick={(event) => {
                event.stopPropagation();
                revokeGrant(grant);
              }}
              type="button"
            >
              {ORG_MANAGER_LABELS.revoke}
            </MiniAppButton>
          )}
        </MiniAppTableCell>
      );
  }
}

function getGrantCompactField(
  columnId: GrantDataColumnId,
  grant: NamedGrant,
): MiniAppCompactTableField {
  switch (columnId) {
    case "principal":
      return {
        id: columnId,
        label: GRANT_COLUMN_LABELS[columnId],
        text: getGrantPrincipalLabel(grant),
        title: grant.subjectId,
      };
    case "container":
      return {
        id: columnId,
        label: GRANT_COLUMN_LABELS[columnId],
        text: getContainerDisplayLabel(grant),
        title: getContainerDisplayTitle(grant),
      };
    case "access":
      return {
        id: columnId,
        label: GRANT_COLUMN_LABELS[columnId],
        text: getAccessLabel(grant.accessLevel),
      };
    case "updated":
      return {
        id: columnId,
        label: GRANT_COLUMN_LABELS[columnId],
        text: formatMiniAppDate(grant.updatedAt),
        title: grant.updatedAt,
      };
  }
}

function getGrantRowKey(grant: NamedGrant): string {
  return `${grant.subjectType}:${grant.subjectId}:${grant.containerId}:${grant.accessLevel}`;
}

function getGrantRowActionsLabel(
  grant: NamedGrant,
  hidePrincipalColumn: boolean,
): string {
  const containerLabel = getContainerDisplayLabel(grant);
  const target = hidePrincipalColumn
    ? containerLabel
    : `${getGrantPrincipalLabel(grant)} / ${containerLabel}`;
  return `${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${target}`;
}

interface GrantTableActions {
  canRevokeGrants: boolean;
  mutating: boolean;
  openGrantContextMenu?:
    | ((event: MouseEvent<HTMLElement>, grant: NamedGrant) => void)
    | undefined;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  revokeGrant: (grant: NamedGrant) => void;
}

interface GrantTableRowProps extends GrantTableActions {
  compact: boolean;
  grant: NamedGrant;
  hidePrincipalColumn: boolean;
  keyboardProps: KeyboardRovingItemProps;
  showActions: boolean;
  visibleColumnIds: ReadonlyArray<GrantTableColumnId>;
}

function GrantTableRow({
  canRevokeGrants,
  compact,
  grant,
  hidePrincipalColumn,
  keyboardProps,
  mutating,
  openGrantContextMenu,
  openGrantRoute,
  revokeGrant,
  showActions,
  visibleColumnIds,
}: GrantTableRowProps) {
  const canRevokeGrant = canRevokeGrants && !grant.isBuiltin;
  const openGrantDetailRoute = () =>
    openGrantRoute({
      containerId: grant.containerId,
      subjectId: grant.subjectId,
      subjectType: grant.subjectType,
    });
  const renderCell = (columnId: GrantTableColumnId) =>
    renderGrantCell(columnId, {
      canRevokeGrant,
      grant,
      mutating,
      revokeGrant,
    });
  const compactPrimaryColumnIds = hidePrincipalColumn
    ? GRANT_SUBJECT_COMPACT_PRIMARY_COLUMN_IDS
    : GRANT_COMPACT_PRIMARY_COLUMN_IDS;

  return (
    <MiniAppTableRow
      {...keyboardProps}
      interactive
      onClick={openGrantDetailRoute}
      onContextMenu={
        openGrantContextMenu
          ? (event) => openGrantContextMenu(event, grant)
          : undefined
      }
      role="button"
    >
      {compact ? (
        <MiniAppCompactTableCell
          primary={compactPrimaryColumnIds
            .filter((id) => visibleColumnIds.includes(id))
            .map((id) => getGrantCompactField(id, grant))}
          secondary={GRANT_COMPACT_SECONDARY_COLUMN_IDS.filter((id) =>
            visibleColumnIds.includes(id),
          ).map((id) => getGrantCompactField(id, grant))}
        />
      ) : (
        visibleColumnIds.map(renderCell)
      )}
      {showActions ? (
        <MiniAppRowActionsCell
          label={getGrantRowActionsLabel(grant, hidePrincipalColumn)}
          onOpen={(event) => openGrantContextMenu?.(event, grant)}
        />
      ) : (
        renderCell("action")
      )}
    </MiniAppTableRow>
  );
}

export function GrantTable({
  canRevokeGrants,
  emptyLabel,
  grants,
  hidePrincipalColumn = false,
  label,
  mutating,
  openGrantContextMenu,
  openGrantRoute,
  revokeGrant,
}: GrantTableActions & {
  emptyLabel: string;
  grants: ReadonlyArray<NamedGrant>;
  /** Omits the repeating "Shared with" column when every row shares one subject. */
  hidePrincipalColumn?: boolean | undefined;
  label: string;
}) {
  const virtualGrants = useMiniAppCompactTableRows({ rows: grants });
  const { compact, rowHeight } = virtualGrants;
  const keyboard = useKeyboardListNavigation({
    frame: virtualGrants.frame,
    getItemKey: getGrantRowKey,
    items: virtualGrants.rows,
    offset: virtualGrants.offset,
    primary: true,
    rowHeight,
    totalCount: virtualGrants.totalCount,
  });
  // The kebab replaces the inline Revoke button and opens the same Open /
  // Revoke menu right-click / long-press does.
  const { columns, showActions, visibleColumnIds } = useOrgManagerTableColumns(
    hidePrincipalColumn
      ? GRANT_SUBJECT_TABLE_COLUMNS_CONFIG
      : GRANT_TABLE_COLUMNS_CONFIG,
    { compact, openRowContextMenu: openGrantContextMenu },
  );

  if (grants.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">{emptyLabel}</MiniAppStatus>
    );
  }

  return (
    <MiniAppTableFrame
      className={`mini-app-table-frame--virtual mini-app-table-frame--compact mini-app-table-frame--bleed mini-app-table-frame--edges org-manager-virtual-table${
        compact ? " mini-app-table-frame--two-line" : ""
      }`}
      ref={virtualGrants.frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={label}
        columns={columns}
        ref={keyboard.setContainerNode}
      >
        <MiniAppVirtualTableRows
          bottomPadding={virtualGrants.bottomPadding}
          colSpan={columns.length}
          topPadding={virtualGrants.topPadding}
        >
          {virtualGrants.rows.map((grant, localIndex) => {
            const key = getGrantRowKey(grant);
            return (
              <GrantTableRow
                canRevokeGrants={canRevokeGrants}
                compact={compact}
                grant={grant}
                hidePrincipalColumn={hidePrincipalColumn}
                key={key}
                keyboardProps={keyboard.getItemProps({
                  index: virtualGrants.offset + localIndex,
                  key,
                  onActivate: () =>
                    openGrantRoute({
                      containerId: grant.containerId,
                      subjectId: grant.subjectId,
                      subjectType: grant.subjectType,
                    }),
                })}
                mutating={mutating}
                openGrantContextMenu={openGrantContextMenu}
                openGrantRoute={openGrantRoute}
                revokeGrant={revokeGrant}
                showActions={showActions}
                visibleColumnIds={visibleColumnIds}
              />
            );
          })}
        </MiniAppVirtualTableRows>
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
