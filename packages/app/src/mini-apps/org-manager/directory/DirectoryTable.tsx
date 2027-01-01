import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import type { MouseEvent } from "react";
import type { KeyboardRovingItemProps } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowActionsCell,
  MiniAppTableRow,
} from "../../../components/mini-app/MiniAppTable";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import { EMPTY_PROFILE_DISPLAY_NAMES, getRosterUserLabel } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  type OrgManagerCell,
  OrgManagerRowCells,
  OrgManagerTable,
  type OrgManagerTableLayout,
  useOrgManagerTable,
} from "../tables/OrgManagerTable";
import { defineOrgManagerTableColumns } from "../tables/orgManagerTableColumns";

export type DirectoryContextMenuHandler = (
  event: MouseEvent<HTMLElement>,
) => void;
export type RosterUserContextMenuHandler = (
  event: MouseEvent<HTMLElement>,
  userId: string,
) => void;

type DirectoryTableColumnId = "user" | "status" | "joined";

function getDirectoryUserStatusLabel(
  user: OrganizationDirectoryUser,
  syncSeatUserIds: ReadonlySet<string> | null,
): string {
  if (user.status === "disabled") return ORG_MANAGER_LABELS.disabled;
  if (user.leaveRequest) return ORG_MANAGER_LABELS.leaveRequested;
  if (syncSeatUserIds !== null && !syncSeatUserIds.has(user.userId)) {
    return ORG_MANAGER_LABELS.syncSeatUnavailable;
  }
  return ORG_MANAGER_LABELS.active;
}

const DIRECTORY_TABLE_COLUMNS =
  defineOrgManagerTableColumns<DirectoryTableColumnId>({
    dataColumns: [
      { id: "user", header: ORG_MANAGER_LABELS.user, width: "42%" },
      { id: "status", header: ORG_MANAGER_LABELS.status, width: "7rem" },
      { id: "joined", header: ORG_MANAGER_LABELS.joined, width: "8rem" },
    ],
    pinnedColumnIds: ["user"],
    storageKey: "tearleads.org-manager.directory:hidden-columns",
  });

function isDirectoryAreaContextMenuTarget(
  event: MouseEvent<HTMLElement>,
): boolean {
  if (!(event.target instanceof Element)) {
    return true;
  }

  const tableRow = event.target.closest(".mini-app-table-row");
  return (
    !tableRow ||
    tableRow.classList.contains("mini-app-virtual-table-spacer-row")
  );
}

function getDirectoryUserCell(
  columnId: DirectoryTableColumnId,
  params: {
    profileDisplayNamesByUserId: ReadonlyMap<string, string>;
    syncSeatUserIds: ReadonlySet<string> | null;
    user: OrganizationDirectoryUser;
  },
): OrgManagerCell {
  const { profileDisplayNamesByUserId, syncSeatUserIds, user } = params;
  switch (columnId) {
    case "user":
      return {
        text: getRosterUserLabel(user, profileDisplayNamesByUserId),
        title: user.userId,
      };
    case "status":
      return { text: getDirectoryUserStatusLabel(user, syncSeatUserIds) };
    case "joined":
      return { text: formatMiniAppDate(user.joinedAt), title: user.joinedAt };
  }
}

function DirectoryUserRow({
  keyboardProps,
  openRosterUserContextMenu,
  profileDisplayNamesByUserId,
  selectedUserId,
  selectUser,
  syncSeatUserIds,
  table,
  user,
}: {
  keyboardProps?: KeyboardRovingItemProps | undefined;
  openRosterUserContextMenu?: RosterUserContextMenuHandler | undefined;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  selectedUserId?: string | null | undefined;
  selectUser?: ((userId: string) => void) | undefined;
  syncSeatUserIds: ReadonlySet<string> | null;
  table: OrgManagerTableLayout<DirectoryTableColumnId>;
  user: OrganizationDirectoryUser;
}) {
  const isSelected = selectedUserId === user.userId;
  const openUserDetail = () => selectUser?.(user.userId);
  return (
    <MiniAppTableRow
      {...keyboardProps}
      aria-selected={selectUser ? isSelected : undefined}
      interactive={Boolean(selectUser || openRosterUserContextMenu)}
      onClick={selectUser ? openUserDetail : undefined}
      onContextMenu={
        openRosterUserContextMenu
          ? (event) => openRosterUserContextMenu(event, user.userId)
          : undefined
      }
      selected={isSelected}
    >
      <OrgManagerRowCells
        getCell={(columnId) =>
          getDirectoryUserCell(columnId, {
            profileDisplayNamesByUserId,
            syncSeatUserIds,
            user,
          })
        }
        table={table}
      />
      {table.showActions ? (
        <MiniAppRowActionsCell
          label={`${ORG_MANAGER_LABELS.rowActionsButtonPrefix} ${getRosterUserLabel(
            user,
            profileDisplayNamesByUserId,
          )}`}
          onOpen={(event) => openRosterUserContextMenu?.(event, user.userId)}
        />
      ) : null}
    </MiniAppTableRow>
  );
}

export function DirectoryTable({
  directory,
  pending,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
  selectedUserId,
  openRosterUserContextMenu,
  selectUser,
  syncSeatUserIds = null,
}: {
  directory: OrganizationDirectory | null;
  // The roster is still being fetched (or has not been fetched yet), so an
  // absent directory is not evidence that there is nothing to show.
  pending: boolean;
  openRosterUserContextMenu?: RosterUserContextMenuHandler | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
  selectedUserId?: string | null;
  selectUser?: ((userId: string) => void) | undefined;
  syncSeatUserIds?: ReadonlySet<string> | null | undefined;
}) {
  const users = directory?.users ?? [];
  const table = useOrgManagerTable({
    config: DIRECTORY_TABLE_COLUMNS,
    defaultActiveKey: selectedUserId,
    getRowKey: (user: OrganizationDirectoryUser) => user.userId,
    interactive: Boolean(selectUser || openRosterUserContextMenu),
    openRowContextMenu: openRosterUserContextMenu,
    rows: users,
  });

  if (!directory) {
    return pending ? (
      <MiniAppStatePanel busy title={ORG_MANAGER_LABELS.syncingDirectory} />
    ) : (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.directoryUnavailable}
      </MiniAppStatus>
    );
  }

  if (users.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.noDirectUsers}
      </MiniAppStatus>
    );
  }

  return (
    <OrgManagerTable
      label={ORG_MANAGER_LABELS.directory}
      renderRow={(user, getKeyboardProps) => (
        <DirectoryUserRow
          keyboardProps={getKeyboardProps(
            selectUser ? () => selectUser(user.userId) : undefined,
          )}
          openRosterUserContextMenu={openRosterUserContextMenu}
          profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          selectedUserId={selectedUserId}
          selectUser={selectUser}
          syncSeatUserIds={syncSeatUserIds}
          table={table}
          user={user}
        />
      )}
      table={table}
    />
  );
}

export function DirectoryListSection({
  directory,
  pending,
  openDirectoryContextMenu,
  openRosterUserContextMenu,
  profileDisplayNamesByUserId,
  selectedUserId,
  selectUser,
  syncSeatUserIds = null,
}: {
  directory: OrganizationDirectory;
  pending: boolean;
  openDirectoryContextMenu?: DirectoryContextMenuHandler | undefined;
  openRosterUserContextMenu?: RosterUserContextMenuHandler | undefined;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  selectedUserId: string | null;
  selectUser: (userId: string | null) => void;
  syncSeatUserIds?: ReadonlySet<string> | null | undefined;
}) {
  return (
    <section
      aria-label={ORG_MANAGER_LABELS.directory}
      className="org-manager-panel org-manager-panel--context-target"
      onContextMenu={(event) => {
        if (
          event.defaultPrevented ||
          !isDirectoryAreaContextMenuTarget(event)
        ) {
          return;
        }

        openDirectoryContextMenu?.(event);
      }}
    >
      <DirectoryTable
        directory={directory}
        pending={pending}
        openRosterUserContextMenu={openRosterUserContextMenu}
        profileDisplayNamesByUserId={profileDisplayNamesByUserId}
        selectedUserId={selectedUserId}
        selectUser={selectUser}
        syncSeatUserIds={syncSeatUserIds}
      />
    </section>
  );
}
