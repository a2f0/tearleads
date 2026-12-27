import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import type { MiniAppSelectMenuOption } from "../../../../components/mini-app/controls/MiniAppSelectMenuState";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { compactId } from "../compactId";

type ExplorerContainerInfoRemoteInfo = NonNullable<ContainerInfo["remoteInfo"]>;

type ExplorerContainerInfoDirectGrant =
  ExplorerContainerInfoRemoteInfo["grants"][number];

export type ExplorerContainerInfoGrantRowItem =
  ExplorerContainerInfoRemoteInfo["grantRows"][number];

const CONTAINER_INFO_PERMISSION_LABELS = {
  admin: EXPLORER_LABELS.containerInfoPermissionAdmin,
  read: EXPLORER_LABELS.containerInfoPermissionRead,
  write: EXPLORER_LABELS.containerInfoPermissionWrite,
} satisfies Record<ContainerShareAccessLevel, string>;

export function getContainerInfoPermissionLabel(
  accessLevel: ContainerShareAccessLevel,
): string {
  return CONTAINER_INFO_PERMISSION_LABELS[accessLevel];
}

function isRootContainerRemoteInfo(
  remoteInfo: ExplorerContainerInfoRemoteInfo,
): boolean {
  const path = remoteInfo.security?.path;
  if (!path || path.length === 0) {
    return false;
  }
  return path.at(-1)?.parentContainerId === null;
}

export function findDirectContainerGrant(
  remoteInfo: ExplorerContainerInfoRemoteInfo,
  subjectType: ExplorerContainerInfoDirectGrant["subjectType"],
  subjectId: string,
): ExplorerContainerInfoDirectGrant | undefined {
  return remoteInfo.grants.find(
    (grant) =>
      grant.subjectType === subjectType && grant.subjectId === subjectId,
  );
}

/**
 * The server refuses revoking or changing the access level of the built-in
 * Admins admin grant on an organization root container (`builtinGrants.ts`).
 * Ordinary child containers and non-Admins groups (including Members on root)
 * can change level freely.
 */
function isUnchangeableBuiltinDirectGrant(params: {
  readonly directGrant: ExplorerContainerInfoDirectGrant | undefined;
  readonly group: OrganizationGroupSummary | undefined;
  readonly isRootContainer: boolean;
  readonly memberGroupId?: string | null | undefined;
}): boolean {
  const { directGrant, group, isRootContainer, memberGroupId } = params;
  if (
    !isRootContainer ||
    !directGrant ||
    directGrant.subjectType !== "group" ||
    directGrant.accessLevel !== "admin" ||
    !group?.isBuiltin
  ) {
    return false;
  }
  return memberGroupId
    ? group.groupId !== memberGroupId
    : group.name === "Admins";
}

// Groups a folder can be shared with or have its direct access level updated
// for: current, carrying a readable signed name (which the share binds to), and
// not holding an unchangeable built-in grant on this container.
export function getContainerInfoShareableGroups(
  remoteInfo: ExplorerContainerInfoRemoteInfo,
  memberGroupId?: string | null | undefined,
): OrganizationGroupSummary[] {
  const isRootContainer = isRootContainerRemoteInfo(remoteInfo);
  return remoteInfo.groups.filter((group) => {
    if (!group.currentState || group.nameUnreadable || group.name === "") {
      return false;
    }
    const directGrant = findDirectContainerGrant(
      remoteInfo,
      "group",
      group.groupId,
    );
    return !isUnchangeableBuiltinDirectGrant({
      directGrant,
      group,
      isRootContainer,
      memberGroupId,
    });
  });
}

// Roster members a folder can be shared with directly or have their direct
// access level updated: active and not the viewer.
function getContainerInfoShareableUsers(
  _remoteInfo: ExplorerContainerInfoRemoteInfo,
  directoryUsers: ReadonlyArray<OrganizationDirectoryUser>,
): OrganizationDirectoryUser[] {
  return directoryUsers.filter(
    (user) => user.status === "active" && !user.isSelf,
  );
}

export function getShareableGroupOptions(
  remoteInfo: ExplorerContainerInfoRemoteInfo | null | undefined,
  memberGroupId?: string | null | undefined,
): MiniAppSelectMenuOption[] {
  if (!remoteInfo) {
    return [];
  }
  return getContainerInfoShareableGroups(remoteInfo, memberGroupId).map(
    (group) => {
      const directGrant = findDirectContainerGrant(
        remoteInfo,
        "group",
        group.groupId,
      );
      return directGrant
        ? {
            id: group.groupId,
            label: group.name,
            secondaryLabel: getContainerInfoPermissionLabel(
              directGrant.accessLevel,
            ),
          }
        : { id: group.groupId, label: group.name };
    },
  );
}

export function getShareableUserOptions(
  remoteInfo: ExplorerContainerInfoRemoteInfo | null | undefined,
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined,
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined,
): MiniAppSelectMenuOption[] {
  if (!remoteInfo || !readModelProjection) {
    return [];
  }
  return getContainerInfoShareableUsers(
    remoteInfo,
    readModelProjection.directory.users,
  ).map((user) => {
    const userIdLabel = compactId(user.userId);
    const displayName = resolveUserLabel?.(user.userId);
    const directGrant = findDirectContainerGrant(
      remoteInfo,
      "user",
      user.userId,
    );
    const permissionLabel = directGrant
      ? getContainerInfoPermissionLabel(directGrant.accessLevel)
      : null;
    // A profile name may repeat, so the ID stays visible in the menu.
    if (displayName) {
      return {
        id: user.userId,
        label: displayName,
        secondaryLabel: permissionLabel
          ? `${userIdLabel} · ${permissionLabel}`
          : userIdLabel,
      };
    }
    return permissionLabel
      ? { id: user.userId, label: userIdLabel, secondaryLabel: permissionLabel }
      : { id: user.userId, label: userIdLabel };
  });
}

export function canChangeGrantRowPermission(params: {
  readonly grant: ExplorerContainerInfoGrantRowItem;
  readonly shareableGroupIds: ReadonlySet<string>;
  readonly shareableUserIds: ReadonlySet<string>;
}): boolean {
  const { grant, shareableGroupIds, shareableUserIds } = params;
  if (grant.inherited) {
    return false;
  }
  return grant.subjectType === "group"
    ? shareableGroupIds.has(grant.subjectId)
    : shareableUserIds.has(grant.subjectId);
}
