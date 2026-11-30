import type { OrganizationGroupMember } from "@tearleads/client-sdk";
import { Menu, MenuItem, useContextMenuState } from "@tearleads/windowing";
import { type MouseEvent, useEffect } from "react";
import { UserMinusIcon } from "../../../components/icons/themedIcons";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRow,
  MiniAppRowButton,
  MiniAppRowText,
} from "../../../components/mini-app/rows/MiniAppRow";
import {
  MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT,
  MiniAppVirtualList,
  MiniAppVirtualListFrame,
  MiniAppVirtualListRow,
  useMiniAppVirtualRows,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { MiniAppRowActionsKebab } from "../../shared/list-panel/MiniAppListPanel";
import { getRosterUserLabel } from "../display";
import { getOrgManagerPolicyRoleLabel, ORG_MANAGER_LABELS } from "../labels";

function GroupMemberRow({
  label,
  member,
  menuOpen,
  openMenu,
  openRosterUser,
  ownerProtected,
  removing,
}: {
  label: string;
  member: OrganizationGroupMember;
  menuOpen: boolean;
  /** Absent when the viewer cannot change the group: no kebab, no menu. */
  openMenu: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  openRosterUser: (userId: string) => void;
  ownerProtected: boolean;
  removing: boolean;
}) {
  return (
    <MiniAppRow
      className="org-manager-member-row"
      density="roomy"
      onContextMenu={openMenu}
      selected={menuOpen}
      variant="framed"
    >
      <MiniAppRowButton
        className="org-manager-member-button"
        onClick={() => openRosterUser(member.userId)}
        onContextMenu={openMenu}
      >
        <strong title={member.userId}>{label}</strong>
        <MiniAppRowText
          muted
          title={
            ownerProtected
              ? ORG_MANAGER_LABELS.personalOrganizationOwnerProtection
              : undefined
          }
        >
          {getOrgManagerPolicyRoleLabel(member.role)}
          {ownerProtected
            ? ` · ${ORG_MANAGER_LABELS.personalOrganizationOwner}`
            : null}
        </MiniAppRowText>
      </MiniAppRowButton>
      {removing ? (
        <MiniAppStatus as="span" busy>
          {ORG_MANAGER_LABELS.removingMember}
        </MiniAppStatus>
      ) : null}
      {openMenu ? (
        <MiniAppRowActionsKebab openContextMenu={openMenu} rowName={label} />
      ) : null}
    </MiniAppRow>
  );
}

export function GroupMembers({
  canMutateGroup,
  members,
  mutating,
  openRosterUser,
  profileDisplayNamesByUserId,
  protectedUserId,
  protectSelf,
  removeMember,
  removingUserId,
  userId,
}: {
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
}) {
  const virtualMembers = useMiniAppVirtualRows({
    rowHeight: MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT,
    rows: members,
  });
  // One menu for the list, keyed by member. The kebab and a right-click /
  // long-press on the row open the same actions.
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<string>();
  const menuMember =
    contextMenu && canMutateGroup
      ? members.find((member) => member.userId === contextMenu.id)
      : undefined;
  // A menu whose member left the list, or whose viewer lost the authority to
  // change the group, is closed for good: left open in state it would come
  // back by itself when the member or the authority returned.
  const menuOrphaned = contextMenu !== null && !menuMember;
  useEffect(() => {
    if (menuOrphaned) {
      closeContextMenu();
    }
  }, [closeContextMenu, menuOrphaned]);

  if (members.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.noGroupMembers}
      </MiniAppStatus>
    );
  }

  const adminCount = members.filter((member) => member.role === "admin").length;
  const canRemove = (member: OrganizationGroupMember) =>
    !(protectSelf && member.userId === userId) &&
    member.userId !== protectedUserId &&
    !(member.role === "admin" && adminCount <= 1) &&
    member.userId !== removingUserId &&
    !mutating;

  return (
    <MiniAppVirtualListFrame
      className="org-manager-virtual-list"
      ref={virtualMembers.frameRef}
      rowHeight={MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT}
    >
      <MiniAppVirtualList
        bottomPadding={virtualMembers.bottomPadding}
        topPadding={virtualMembers.topPadding}
      >
        {virtualMembers.rows.map((member) => (
          <MiniAppVirtualListRow key={member.userId}>
            <GroupMemberRow
              label={getRosterUserLabel(
                { isSelf: member.userId === userId, userId: member.userId },
                profileDisplayNamesByUserId,
              )}
              member={member}
              menuOpen={menuMember?.userId === member.userId}
              openMenu={
                canMutateGroup
                  ? (event) => openContextMenu(event, member.userId)
                  : undefined
              }
              openRosterUser={openRosterUser}
              ownerProtected={member.userId === protectedUserId}
              removing={member.userId === removingUserId}
            />
          </MiniAppVirtualListRow>
        ))}
      </MiniAppVirtualList>
      {menuMember && contextMenu ? (
        <Menu
          direction="down"
          onClose={closeContextMenu}
          position={contextMenu.position}
        >
          <MenuItem
            disabled={!canRemove(menuMember)}
            icon={UserMinusIcon}
            label={ORG_MANAGER_LABELS.remove}
            onClick={() => {
              closeContextMenu();
              removeMember(menuMember.userId);
            }}
          />
        </Menu>
      ) : null}
    </MiniAppVirtualListFrame>
  );
}
