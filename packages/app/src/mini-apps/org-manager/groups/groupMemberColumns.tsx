import type { OrganizationGroupMember } from "@tearleads/client-sdk";
import type { ReactNode } from "react";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import {
  type MiniAppColumnMenuOption,
  type MiniAppCompactTableField,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { getOrgManagerPolicyRoleLabel, ORG_MANAGER_LABELS } from "../labels";

export type GroupMemberColumnId = "user" | "role" | "status";

const GROUP_MEMBER_COLUMN_IDS: ReadonlyArray<GroupMemberColumnId> = [
  "user",
  "role",
  "status",
];
const GROUP_MEMBER_TOGGLEABLE_COLUMN_IDS: ReadonlyArray<GroupMemberColumnId> = [
  "role",
  "status",
];
const GROUP_MEMBER_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<GroupMemberColumnId>
> = [
  { id: "role", label: ORG_MANAGER_LABELS.role },
  { id: "status", label: ORG_MANAGER_LABELS.status },
];

// The user column takes the spare width; the reader can drag the edges
// between it and the sized columns, as in Explorer's item list.
const GROUP_MEMBER_TABLE_COLUMNS = [
  {
    id: "user",
    header: ORG_MANAGER_LABELS.user,
    minWidth: "10rem",
    resizeLabel: ORG_MANAGER_LABELS.user,
  },
  {
    id: "role",
    header: ORG_MANAGER_LABELS.role,
    resizeLabel: ORG_MANAGER_LABELS.role,
    width: "7rem",
  },
  {
    id: "status",
    header: ORG_MANAGER_LABELS.status,
    resizeLabel: ORG_MANAGER_LABELS.status,
    width: "10rem",
  },
] satisfies ReadonlyArray<MiniAppTableColumn & { id: GroupMemberColumnId }>;

const GROUP_MEMBER_COLUMN_LABELS: Readonly<
  Record<GroupMemberColumnId, string>
> = {
  role: ORG_MANAGER_LABELS.role,
  status: ORG_MANAGER_LABELS.status,
  user: ORG_MANAGER_LABELS.user,
};

export const GROUP_MEMBER_TABLE_COLUMNS_CONFIG = {
  allColumnIds: GROUP_MEMBER_COLUMN_IDS,
  columnLabels: GROUP_MEMBER_COLUMN_LABELS,
  dataColumns: GROUP_MEMBER_TABLE_COLUMNS,
  menuOptions: GROUP_MEMBER_COLUMN_MENU_OPTIONS,
  storageKey: "tearleads.org-manager.group-members:hidden-columns",
  toggleableColumnIds: GROUP_MEMBER_TOGGLEABLE_COLUMN_IDS,
};

export const GROUP_MEMBER_COLUMN_WIDTHS_STORAGE_KEY =
  "tearleads.org-manager.group-members:column-widths";

export interface GroupMemberCellParams {
  label: string;
  member: OrganizationGroupMember;
  ownerProtected: boolean;
  removing: boolean;
}

// A removal in flight outranks the owner note: the owner is never removable,
// so the two do not meet in practice.
function GroupMemberStatus({
  ownerProtected,
  removing,
}: Pick<GroupMemberCellParams, "ownerProtected" | "removing">): ReactNode {
  if (removing) {
    return (
      <MiniAppStatus as="span" busy>
        {ORG_MANAGER_LABELS.removingMember}
      </MiniAppStatus>
    );
  }

  return ownerProtected ? (
    <MiniAppTableText
      title={ORG_MANAGER_LABELS.personalOrganizationOwnerProtection}
    >
      {ORG_MANAGER_LABELS.personalOrganizationOwner}
    </MiniAppTableText>
  ) : null;
}

export function renderGroupMemberCell(
  columnId: GroupMemberColumnId,
  params: GroupMemberCellParams,
): ReactNode {
  const { label, member, ownerProtected, removing } = params;
  switch (columnId) {
    case "user":
      return (
        <MiniAppTableCell key="user">
          <MiniAppTableText title={member.userId}>{label}</MiniAppTableText>
        </MiniAppTableCell>
      );
    case "role":
      return (
        <MiniAppTableCell key="role">
          <MiniAppTableText>
            {getOrgManagerPolicyRoleLabel(member.role)}
          </MiniAppTableText>
        </MiniAppTableCell>
      );
    case "status":
      return (
        <MiniAppTableCell key="status">
          <GroupMemberStatus
            ownerProtected={ownerProtected}
            removing={removing}
          />
        </MiniAppTableCell>
      );
  }
}

export function getGroupMemberCompactField(
  columnId: GroupMemberColumnId,
  params: GroupMemberCellParams,
): MiniAppCompactTableField {
  const { label, member, ownerProtected, removing } = params;
  switch (columnId) {
    case "user":
      return {
        id: columnId,
        label: GROUP_MEMBER_COLUMN_LABELS[columnId],
        text: label,
        title: member.userId,
      };
    case "role":
      return {
        id: columnId,
        label: GROUP_MEMBER_COLUMN_LABELS[columnId],
        text: getOrgManagerPolicyRoleLabel(member.role),
      };
    case "status":
      // The progress keeps its live status role on a phone, so it is content
      // rather than text; the owner note stays text with its explanation.
      return removing
        ? {
            content: (
              <GroupMemberStatus ownerProtected={false} removing={removing} />
            ),
            id: columnId,
          }
        : {
            id: columnId,
            label: GROUP_MEMBER_COLUMN_LABELS[columnId],
            text: ownerProtected
              ? ORG_MANAGER_LABELS.personalOrganizationOwner
              : "",
            title: ownerProtected
              ? ORG_MANAGER_LABELS.personalOrganizationOwnerProtection
              : undefined,
          };
  }
}
