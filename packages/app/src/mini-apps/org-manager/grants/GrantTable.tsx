import type { MouseEvent } from "react";
import type { KeyboardRovingItemProps } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowActionsCell,
  MiniAppTableCell,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import {
  getAccessLabel,
  getContainerDisplayLabel,
  getContainerDisplayTitle,
  getGrantPrincipalLabel,
} from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import type { OrgManagerGrantRouteRef } from "../routes";
import {
  type OrgManagerCell,
  OrgManagerRowCells,
  OrgManagerTable,
  type OrgManagerTableLayout,
  useOrgManagerTable,
} from "../tables/OrgManagerTable";
import {
  defineOrgManagerTableColumns,
  type OrgManagerDataColumn,
} from "../tables/orgManagerTableColumns";
import type { NamedGrant } from "./namedGrants";

type GrantColumnId = "principal" | "container" | "access" | "updated";

const GRANT_ATTRIBUTE_COLUMNS: ReadonlyArray<
  OrgManagerDataColumn<GrantColumnId>
> = [
  { id: "access", header: ORG_MANAGER_LABELS.access, width: "7rem" },
  { id: "updated", header: ORG_MANAGER_LABELS.updated, width: "8rem" },
];

// The inline Revoke column trails the data columns whenever the touch kebab
// does not replace it.
const GRANT_ACTION_COLUMN = {
  id: "action",
  header: ORG_MANAGER_LABELS.action,
  width: "6rem",
};

const GRANT_TABLE_COLUMNS = defineOrgManagerTableColumns<GrantColumnId>({
  actionColumn: GRANT_ACTION_COLUMN,
  compactPrimaryColumnIds: ["principal", "container"],
  compactSecondaryColumnIds: ["access", "updated"],
  dataColumns: [
    { id: "principal", header: ORG_MANAGER_LABELS.principal, width: "34%" },
    { id: "container", header: ORG_MANAGER_LABELS.container, width: "34%" },
    ...GRANT_ATTRIBUTE_COLUMNS,
  ],
  pinnedColumnIds: ["principal"],
  storageKey: "tearleads.org-manager.grants:hidden-columns",
});

const GRANT_SUBJECT_TABLE_COLUMNS = defineOrgManagerTableColumns<GrantColumnId>(
  {
    actionColumn: GRANT_ACTION_COLUMN,
    dataColumns: [
      { id: "container", header: ORG_MANAGER_LABELS.container, width: "42%" },
      ...GRANT_ATTRIBUTE_COLUMNS,
    ],
    pinnedColumnIds: ["container"],
    storageKey: "tearleads.org-manager.principal-grants:hidden-columns",
  },
);

function getGrantCell(
  columnId: GrantColumnId,
  grant: NamedGrant,
): OrgManagerCell {
  switch (columnId) {
    case "principal":
      return { text: getGrantPrincipalLabel(grant), title: grant.subjectId };
    case "container":
      return {
        text: getContainerDisplayLabel(grant),
        title: getContainerDisplayTitle(grant),
      };
    case "access":
      return { text: getAccessLabel(grant.accessLevel) };
    case "updated":
      return {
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

function GrantTableRow({
  canRevokeGrants,
  grant,
  hidePrincipalColumn,
  keyboardProps,
  mutating,
  openGrantContextMenu,
  openGrantDetail,
  revokeGrant,
  table,
}: Omit<GrantTableActions, "openGrantRoute"> & {
  grant: NamedGrant;
  hidePrincipalColumn: boolean;
  keyboardProps: KeyboardRovingItemProps | undefined;
  openGrantDetail: () => void;
  table: OrgManagerTableLayout<GrantColumnId>;
}) {
  return (
    <MiniAppTableRow
      {...keyboardProps}
      interactive
      onClick={openGrantDetail}
      onContextMenu={
        openGrantContextMenu
          ? (event) => openGrantContextMenu(event, grant)
          : undefined
      }
      role="button"
    >
      <OrgManagerRowCells
        getCell={(columnId) => getGrantCell(columnId, grant)}
        table={table}
      />
      {table.showActions ? (
        <MiniAppRowActionsCell
          label={getGrantRowActionsLabel(grant, hidePrincipalColumn)}
          onOpen={(event) => openGrantContextMenu?.(event, grant)}
        />
      ) : (
        <MiniAppTableCell>
          {grant.isBuiltin ? (
            <MiniAppTableText>{ORG_MANAGER_LABELS.builtIn}</MiniAppTableText>
          ) : (
            <MiniAppButton
              block
              disabled={!canRevokeGrants || mutating}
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
  // The kebab replaces the inline Revoke button and opens the same Open /
  // Revoke menu right-click / long-press does.
  const table = useOrgManagerTable({
    config: hidePrincipalColumn
      ? GRANT_SUBJECT_TABLE_COLUMNS
      : GRANT_TABLE_COLUMNS,
    getRowKey: getGrantRowKey,
    openRowContextMenu: openGrantContextMenu,
    rows: grants,
  });

  if (grants.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">{emptyLabel}</MiniAppStatus>
    );
  }

  return (
    <OrgManagerTable
      label={label}
      renderRow={(grant, getKeyboardProps) => {
        const openGrantDetail = () =>
          openGrantRoute({
            containerId: grant.containerId,
            subjectId: grant.subjectId,
            subjectType: grant.subjectType,
          });
        return (
          <GrantTableRow
            canRevokeGrants={canRevokeGrants}
            grant={grant}
            hidePrincipalColumn={hidePrincipalColumn}
            keyboardProps={getKeyboardProps(openGrantDetail)}
            mutating={mutating}
            openGrantContextMenu={openGrantContextMenu}
            openGrantDetail={openGrantDetail}
            revokeGrant={revokeGrant}
            table={table}
          />
        );
      }}
      table={table}
    />
  );
}
