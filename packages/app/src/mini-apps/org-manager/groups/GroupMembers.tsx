import type { OrganizationGroupMember } from "@tearleads/client-sdk";
import { Menu, MenuItem, useContextMenuState } from "@tearleads/windowing";
import { type ComponentProps, type MouseEvent, useEffect } from "react";
import { UserMinusIcon } from "../../../components/icons/themedIcons";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppCompactTableCell,
  MiniAppRowActionsCell,
  MiniAppTable,
  MiniAppTableFrame,
  MiniAppTableRow,
  useMiniAppColumnWidths,
  useMiniAppCompactTableRows,
} from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableSpacerRow,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { getRosterUserLabel } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { useOrgManagerTableColumns } from "../orgManagerTableColumns";
import {
  GROUP_MEMBER_COLUMN_WIDTHS_STORAGE_KEY,
  GROUP_MEMBER_TABLE_COLUMNS_CONFIG,
  type GroupMemberCellParams,
  type GroupMemberColumnId,
  getGroupMemberCompactField,
  renderGroupMemberCell,
} from "./groupMemberColumns";

type GroupMemberContextMenuHandler = (
  event: MouseEvent<HTMLElement>,
  userId: string,
) => void;

function GroupMemberRow({
  compact,
  keyboardProps,
  menuOpen,
  openMemberContextMenu,
  openRosterUser,
  showActions,
  visibleColumnIds,
  ...cellParams
}: GroupMemberCellParams & {
  compact: boolean;
  keyboardProps: KeyboardRovingItemProps;
  menuOpen: boolean;
  /** Absent when the viewer cannot change the group: no kebab, no menu. */
  openMemberContextMenu: GroupMemberContextMenuHandler | undefined;
  openRosterUser: (userId: string) => void;
  showActions: boolean;
  visibleColumnIds: ReadonlyArray<GroupMemberColumnId>;
}) {
  const { label, member } = cellParams;
  const compactFields = visibleColumnIds.map((columnId) =>
    getGroupMemberCompactField(columnId, cellParams),
  );

  return (
    <MiniAppTableRow
      {...keyboardProps}
      className="org-manager-member-row"
      interactive
      onClick={() => openRosterUser(member.userId)}
      onContextMenu={
        openMemberContextMenu
          ? (event) => openMemberContextMenu(event, member.userId)
          : undefined
      }
      selected={menuOpen}
    >
      {compact ? (
        <MiniAppCompactTableCell
          primary={compactFields.slice(0, 1)}
          secondary={compactFields.slice(1)}
        />
      ) : (
        visibleColumnIds.map((columnId) =>
          renderGroupMemberCell(columnId, cellParams),
        )
      )}
      {showActions ? (
        <MiniAppRowActionsCell
          label={`${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${label}`}
          onOpen={(event) => openMemberContextMenu?.(event, member.userId)}
        />
      ) : null}
    </MiniAppTableRow>
  );
}

interface GroupMembersProps {
  canMutateGroup: boolean;
  members: ReadonlyArray<OrganizationGroupMember>;
  mutating: boolean;
  openRosterUser: (userId: string) => void;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  protectedUserId: string | null;
  /** Built-in groups keep the signed-in user from removing themselves. */
  protectSelf: boolean;
  removeMember: (userId: string) => void;
  /** The member whose removal is in flight; its row shows progress. */
  removingUserId: string | null;
  userId: string | null;
}

function isGroupMemberRemovable(
  member: OrganizationGroupMember,
  props: GroupMembersProps,
): boolean {
  // Of the two built-in groups, Admins has to keep an admin, and holds nobody
  // else. In Members only the founder is an admin, but never alone if somebody
  // else can remove them: the API keeps everybody in Admins in Members as well.
  const isLastOfAdmins =
    props.protectSelf && member.role === "admin" && props.members.length <= 1;
  return (
    !(props.protectSelf && member.userId === props.userId) &&
    member.userId !== props.protectedUserId &&
    !isLastOfAdmins &&
    member.userId !== props.removingUserId &&
    !props.mutating
  );
}

/**
 * One menu for the table, keyed by member. The kebab and a right-click /
 * long-press on the row open the same actions, and only for a viewer who can
 * change the group.
 */
function useGroupMemberMenu(
  canMutateGroup: boolean,
  members: ReadonlyArray<OrganizationGroupMember>,
) {
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<string>();
  const member =
    contextMenu && canMutateGroup
      ? members.find((candidate) => candidate.userId === contextMenu.id)
      : undefined;
  // A menu whose member left the list, or whose viewer lost the authority to
  // change the group, is closed for good: left open in state it would come
  // back by itself when the member or the authority returned.
  const orphaned = contextMenu !== null && !member;
  useEffect(() => {
    if (orphaned) {
      closeContextMenu();
    }
  }, [closeContextMenu, orphaned]);

  const openMemberContextMenu: GroupMemberContextMenuHandler | undefined =
    canMutateGroup ? openContextMenu : undefined;
  return {
    closeContextMenu,
    open:
      member && contextMenu ? { member, position: contextMenu.position } : null,
    openMemberContextMenu,
  };
}

function GroupMemberMenu({
  member,
  onClose,
  position,
  removable,
  removeMember,
}: {
  member: OrganizationGroupMember;
  onClose: () => void;
  position: ComponentProps<typeof Menu>["position"];
  removable: boolean;
  removeMember: (userId: string) => void;
}) {
  return (
    <Menu direction="down" onClose={onClose} position={position}>
      <MenuItem
        disabled={!removable}
        icon={UserMinusIcon}
        label={ORG_MANAGER_LABELS.remove}
        onClick={() => {
          onClose();
          removeMember(member.userId);
        }}
      />
    </Menu>
  );
}

function getGroupMemberCellParams(
  member: OrganizationGroupMember,
  props: GroupMembersProps,
): GroupMemberCellParams {
  return {
    label: getRosterUserLabel(
      { isSelf: member.userId === props.userId, userId: member.userId },
      props.profileDisplayNamesByUserId,
    ),
    member,
    ownerProtected: member.userId === props.protectedUserId,
    removing: member.userId === props.removingUserId,
  };
}

/**
 * The org-manager table parts: virtual rows that fold onto two lines on a
 * phone or in a narrow frame, roving keyboard focus, the column menu, and the
 * reader's column widths, which a folded table has no edges to drag.
 */
function useGroupMembersTable(
  members: ReadonlyArray<OrganizationGroupMember>,
  openMemberContextMenu: GroupMemberContextMenuHandler | undefined,
) {
  const virtualMembers = useMiniAppCompactTableRows({ rows: members });
  const { compact, rowHeight } = virtualMembers;
  const keyboard = useKeyboardListNavigation({
    frame: virtualMembers.frame,
    getItemKey: (member) => member.userId,
    items: virtualMembers.rows,
    offset: virtualMembers.offset,
    primary: true,
    rowHeight,
    totalCount: virtualMembers.totalCount,
  });
  const tableColumns = useOrgManagerTableColumns(
    GROUP_MEMBER_TABLE_COLUMNS_CONFIG,
    { compact, openRowContextMenu: openMemberContextMenu },
  );
  const columnWidths = useMiniAppColumnWidths(
    GROUP_MEMBER_COLUMN_WIDTHS_STORAGE_KEY,
  );

  return {
    ...tableColumns,
    columnWidths: compact ? undefined : columnWidths,
    keyboard,
    virtualMembers,
  };
}

export function GroupMembers(props: GroupMembersProps) {
  const { members, openRosterUser } = props;
  const memberMenu = useGroupMemberMenu(props.canMutateGroup, members);
  const { openMemberContextMenu } = memberMenu;
  const {
    columns,
    columnWidths,
    keyboard,
    showActions,
    virtualMembers,
    visibleColumnIds,
  } = useGroupMembersTable(members, openMemberContextMenu);
  const { compact, rowHeight } = virtualMembers;

  if (members.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.noGroupMembers}
      </MiniAppStatus>
    );
  }

  return (
    <MiniAppTableFrame
      className={`mini-app-table-frame--virtual mini-app-table-frame--compact org-manager-virtual-table${
        compact ? " mini-app-table-frame--two-line" : ""
      }`}
      ref={virtualMembers.frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={ORG_MANAGER_LABELS.members}
        columnWidths={columnWidths}
        columns={columns}
        ref={keyboard.setContainerNode}
      >
        <MiniAppVirtualTableSpacerRow
          colSpan={columns.length}
          height={virtualMembers.topPadding}
        />
        {virtualMembers.rows.map((member, localIndex) => (
          <GroupMemberRow
            {...getGroupMemberCellParams(member, props)}
            compact={compact}
            key={member.userId}
            keyboardProps={keyboard.getItemProps({
              index: virtualMembers.offset + localIndex,
              key: member.userId,
              onActivate: () => openRosterUser(member.userId),
            })}
            menuOpen={memberMenu.open?.member.userId === member.userId}
            openMemberContextMenu={openMemberContextMenu}
            openRosterUser={openRosterUser}
            showActions={showActions}
            visibleColumnIds={visibleColumnIds}
          />
        ))}
        <MiniAppVirtualTableSpacerRow
          colSpan={columns.length}
          height={virtualMembers.bottomPadding}
        />
      </MiniAppTable>
      {memberMenu.open ? (
        <GroupMemberMenu
          member={memberMenu.open.member}
          onClose={memberMenu.closeContextMenu}
          position={memberMenu.open.position}
          removable={isGroupMemberRemovable(memberMenu.open.member, props)}
          removeMember={props.removeMember}
        />
      ) : null}
    </MiniAppTableFrame>
  );
}
