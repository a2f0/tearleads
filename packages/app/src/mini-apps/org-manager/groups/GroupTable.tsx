import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import type { MouseEvent, ReactNode } from "react";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppStatePanel,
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
  getOrgManagerMemberCountLabel,
  groupDisplayName,
  ORG_MANAGER_LABELS,
} from "../labels";
import { useOrgManagerTableColumns } from "../orgManagerTableColumns";
import { GROUP_LABELS } from "./groupLabels";

type GroupTableColumnId = "group" | "members" | "status" | "created";

const GROUP_TABLE_COLUMN_IDS: ReadonlyArray<GroupTableColumnId> = [
  "group",
  "members",
  "status",
  "created",
];
// Phone rows fold into two columns of two lines, like the grant table: the
// group over its member count, and its status over its creation date. A
// single primary field would leave three secondary columns, too many to fit.
const GROUP_COMPACT_PRIMARY_COLUMN_IDS: ReadonlyArray<GroupTableColumnId> = [
  "group",
  "status",
];
const GROUP_COMPACT_SECONDARY_COLUMN_IDS: ReadonlyArray<GroupTableColumnId> = [
  "members",
  "created",
];
const GROUP_TOGGLEABLE_COLUMN_IDS: ReadonlyArray<GroupTableColumnId> = [
  "members",
  "status",
  "created",
];
const GROUP_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<GroupTableColumnId>
> = [
  { id: "members", label: ORG_MANAGER_LABELS.members },
  { id: "status", label: ORG_MANAGER_LABELS.status },
  { id: "created", label: ORG_MANAGER_LABELS.created },
];

const GROUP_TABLE_COLUMNS = [
  {
    id: "group",
    header: ORG_MANAGER_LABELS.group,
    width: "48%",
  },
  {
    id: "members",
    header: ORG_MANAGER_LABELS.members,
    width: "8rem",
  },
  {
    id: "status",
    header: ORG_MANAGER_LABELS.status,
    width: "7rem",
  },
  {
    id: "created",
    header: ORG_MANAGER_LABELS.created,
    width: "8rem",
  },
] satisfies ReadonlyArray<MiniAppTableColumn & { id: GroupTableColumnId }>;

const GROUP_COLUMN_LABELS: Readonly<Record<GroupTableColumnId, string>> = {
  created: ORG_MANAGER_LABELS.created,
  group: ORG_MANAGER_LABELS.group,
  members: ORG_MANAGER_LABELS.members,
  status: ORG_MANAGER_LABELS.status,
};

function renderGroupCell(
  columnId: GroupTableColumnId,
  group: OrganizationGroupSummary,
): ReactNode {
  switch (columnId) {
    case "group":
      return (
        <MiniAppTableCell key="group">
          <MiniAppTableText title={group.groupId}>
            {groupDisplayName(group)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "members":
      return (
        <MiniAppTableCell key="members">
          <MiniAppTableText>
            {group.currentState
              ? getOrgManagerMemberCountLabel(group.currentState.memberCount)
              : ORG_MANAGER_LABELS.uninitialized}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "status":
      return (
        <MiniAppTableCell key="status">
          {group.isBuiltin ? (
            <MiniAppTableText>{ORG_MANAGER_LABELS.builtIn}</MiniAppTableText>
          ) : null}
        </MiniAppTableCell>
      );
    case "created":
      return (
        <MiniAppTableCell key="created">
          <MiniAppTableText title={group.createdAt}>
            {formatMiniAppDate(group.createdAt)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
  }
}

function getGroupCompactField(
  columnId: GroupTableColumnId,
  group: OrganizationGroupSummary,
): MiniAppCompactTableField {
  switch (columnId) {
    case "group":
      return {
        id: columnId,
        label: GROUP_COLUMN_LABELS[columnId],
        text: groupDisplayName(group),
        title: group.groupId,
      };
    case "members":
      return {
        id: columnId,
        label: GROUP_COLUMN_LABELS[columnId],
        text: group.currentState
          ? getOrgManagerMemberCountLabel(group.currentState.memberCount)
          : ORG_MANAGER_LABELS.uninitialized,
      };
    case "status":
      return {
        id: columnId,
        label: GROUP_COLUMN_LABELS[columnId],
        text: group.isBuiltin ? ORG_MANAGER_LABELS.builtIn : "",
      };
    case "created":
      return {
        id: columnId,
        label: GROUP_COLUMN_LABELS[columnId],
        text: formatMiniAppDate(group.createdAt),
        title: group.createdAt,
      };
  }
}

const GROUP_TABLE_COLUMNS_CONFIG = {
  allColumnIds: GROUP_TABLE_COLUMN_IDS,
  columnLabels: GROUP_COLUMN_LABELS,
  compactPrimaryColumnIds: GROUP_COMPACT_PRIMARY_COLUMN_IDS,
  compactSecondaryColumnIds: GROUP_COMPACT_SECONDARY_COLUMN_IDS,
  dataColumns: GROUP_TABLE_COLUMNS,
  menuOptions: GROUP_COLUMN_MENU_OPTIONS,
  storageKey: "tearleads.org-manager.groups:hidden-columns",
  toggleableColumnIds: GROUP_TOGGLEABLE_COLUMN_IDS,
};

function GroupListEmpty({ pending }: { pending: boolean }) {
  return pending ? (
    <MiniAppStatePanel busy title={GROUP_LABELS.loadingGroups} />
  ) : (
    <MiniAppStatus className="org-manager-hint">
      {ORG_MANAGER_LABELS.noGroups}
    </MiniAppStatus>
  );
}

function GroupTable({
  groups,
  openGroupContextMenu,
  pending,
  selectedGroupId,
  setSelectedGroupId,
}: {
  groups: ReadonlyArray<OrganizationGroupSummary>;
  openGroupContextMenu: (
    event: MouseEvent<HTMLElement>,
    groupId: string | null,
  ) => void;
  pending: boolean;
  selectedGroupId: string | null;
  setSelectedGroupId: (groupId: string) => void;
}) {
  const virtualGroups = useMiniAppCompactTableRows({ rows: groups });
  const { compact, rowHeight } = virtualGroups;
  const keyboard = useKeyboardListNavigation({
    defaultActiveKey: selectedGroupId,
    frame: virtualGroups.frame,
    getItemKey: (group) => group.groupId,
    items: virtualGroups.rows,
    offset: virtualGroups.offset,
    primary: true,
    rowHeight,
    totalCount: virtualGroups.totalCount,
  });
  const { columns, showActions, visibleColumnIds } = useOrgManagerTableColumns(
    GROUP_TABLE_COLUMNS_CONFIG,
    { compact, openRowContextMenu: openGroupContextMenu },
  );

  if (groups.length === 0) {
    return <GroupListEmpty pending={pending} />;
  }

  return (
    <MiniAppTableFrame
      className={`mini-app-table-frame--virtual mini-app-table-frame--compact mini-app-table-frame--bleed mini-app-table-frame--edges org-manager-virtual-table${
        compact ? " mini-app-table-frame--two-line" : ""
      }`}
      onContextMenu={(event) => {
        if (event.defaultPrevented) {
          return;
        }

        openGroupContextMenu(event, null);
      }}
      ref={virtualGroups.frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={ORG_MANAGER_LABELS.groups}
        columns={columns}
        ref={keyboard.setContainerNode}
      >
        <MiniAppVirtualTableRows
          bottomPadding={virtualGroups.bottomPadding}
          colSpan={columns.length}
          topPadding={virtualGroups.topPadding}
        >
          {virtualGroups.rows.map((group, localIndex) => {
            const isSelected = selectedGroupId === group.groupId;
            const openGroupDetail = () => setSelectedGroupId(group.groupId);

            return (
              <MiniAppTableRow
                {...keyboard.getItemProps({
                  index: virtualGroups.offset + localIndex,
                  key: group.groupId,
                  onActivate: openGroupDetail,
                })}
                aria-selected={isSelected}
                interactive
                key={group.groupId}
                onClick={openGroupDetail}
                onContextMenu={(event) =>
                  openGroupContextMenu(event, group.groupId)
                }
                selected={isSelected}
              >
                {compact ? (
                  <MiniAppCompactTableCell
                    primary={GROUP_COMPACT_PRIMARY_COLUMN_IDS.filter((id) =>
                      visibleColumnIds.includes(id),
                    ).map((id) => getGroupCompactField(id, group))}
                    secondary={GROUP_COMPACT_SECONDARY_COLUMN_IDS.filter((id) =>
                      visibleColumnIds.includes(id),
                    ).map((id) => getGroupCompactField(id, group))}
                  />
                ) : (
                  visibleColumnIds.map((columnId) =>
                    renderGroupCell(columnId, group),
                  )
                )}
                {showActions ? (
                  <MiniAppRowActionsCell
                    key="actions"
                    label={`${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${groupDisplayName(group)}`}
                    onOpen={(event) =>
                      openGroupContextMenu(event, group.groupId)
                    }
                  />
                ) : null}
              </MiniAppTableRow>
            );
          })}
        </MiniAppVirtualTableRows>
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}

export function GroupListSection({
  groups,
  openGroupContextMenu,
  pending,
  selectedGroupId,
  selectGroup,
}: {
  groups: ReadonlyArray<OrganizationGroupSummary>;
  openGroupContextMenu: (
    event: MouseEvent<HTMLElement>,
    groupId: string | null,
  ) => void;
  pending: boolean;
  selectedGroupId: string | null;
  selectGroup: (groupId: string | null) => void;
}) {
  return (
    <section
      aria-label={ORG_MANAGER_LABELS.groups}
      className="org-manager-panel org-manager-panel--context-target"
      onContextMenu={(event) => {
        if (event.defaultPrevented) {
          return;
        }

        openGroupContextMenu(event, null);
      }}
    >
      <GroupTable
        groups={groups}
        openGroupContextMenu={openGroupContextMenu}
        pending={pending}
        selectedGroupId={selectedGroupId}
        setSelectedGroupId={selectGroup}
      />
    </section>
  );
}
