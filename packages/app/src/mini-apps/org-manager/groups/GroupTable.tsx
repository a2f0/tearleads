import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import type { MouseEvent } from "react";
import {
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowActionsCell,
  MiniAppTableRow,
} from "../../../components/mini-app/MiniAppTable";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import {
  getOrgManagerMemberCountLabel,
  groupDisplayName,
  ORG_MANAGER_LABELS,
} from "../labels";
import {
  type OrgManagerCell,
  OrgManagerRowCells,
  OrgManagerTable,
  useOrgManagerTable,
} from "../tables/OrgManagerTable";
import { defineOrgManagerTableColumns } from "../tables/orgManagerTableColumns";

type GroupTableColumnId = "group" | "members" | "status" | "created";

const GROUP_TABLE_COLUMNS = defineOrgManagerTableColumns<GroupTableColumnId>({
  // Phone rows fold into two columns of two lines, like the grant table: the
  // group over its member count, and its status over its creation date. A
  // single primary field would leave three secondary columns, too many to fit.
  compactPrimaryColumnIds: ["group", "status"],
  compactSecondaryColumnIds: ["members", "created"],
  dataColumns: [
    { id: "group", header: ORG_MANAGER_LABELS.group, width: "48%" },
    { id: "members", header: ORG_MANAGER_LABELS.members, width: "8rem" },
    { id: "status", header: ORG_MANAGER_LABELS.status, width: "7rem" },
    { id: "created", header: ORG_MANAGER_LABELS.created, width: "8rem" },
  ],
  pinnedColumnIds: ["group"],
  storageKey: "tearleads.org-manager.groups:hidden-columns",
});

function getGroupCell(
  columnId: GroupTableColumnId,
  group: OrganizationGroupSummary,
): OrgManagerCell {
  switch (columnId) {
    case "group":
      return { text: groupDisplayName(group), title: group.groupId };
    case "members":
      return {
        text: group.currentState
          ? getOrgManagerMemberCountLabel(group.currentState.memberCount)
          : ORG_MANAGER_LABELS.uninitialized,
      };
    case "status":
      return group.isBuiltin ? { text: ORG_MANAGER_LABELS.builtIn } : null;
    case "created":
      return {
        text: formatMiniAppDate(group.createdAt),
        title: group.createdAt,
      };
  }
}

function GroupListEmpty({ pending }: { pending: boolean }) {
  return pending ? (
    <MiniAppStatePanel busy title={ORG_MANAGER_LABELS.loadingGroups} />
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
  const table = useOrgManagerTable({
    config: GROUP_TABLE_COLUMNS,
    defaultActiveKey: selectedGroupId,
    getRowKey: (group: OrganizationGroupSummary) => group.groupId,
    openRowContextMenu: openGroupContextMenu,
    rows: groups,
  });

  if (groups.length === 0) {
    return <GroupListEmpty pending={pending} />;
  }

  return (
    <OrgManagerTable
      label={ORG_MANAGER_LABELS.groups}
      onContextMenu={(event) => {
        if (event.defaultPrevented) {
          return;
        }

        openGroupContextMenu(event, null);
      }}
      renderRow={(group, getKeyboardProps) => {
        const isSelected = selectedGroupId === group.groupId;
        const openGroupDetail = () => setSelectedGroupId(group.groupId);

        return (
          <MiniAppTableRow
            {...getKeyboardProps(openGroupDetail)}
            aria-selected={isSelected}
            interactive
            onClick={openGroupDetail}
            onContextMenu={(event) =>
              openGroupContextMenu(event, group.groupId)
            }
            selected={isSelected}
          >
            <OrgManagerRowCells
              getCell={(columnId) => getGroupCell(columnId, group)}
              table={table}
            />
            {table.showActions ? (
              <MiniAppRowActionsCell
                label={`${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${groupDisplayName(group)}`}
                onOpen={(event) => openGroupContextMenu(event, group.groupId)}
              />
            ) : null}
          </MiniAppTableRow>
        );
      }}
      table={table}
    />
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
