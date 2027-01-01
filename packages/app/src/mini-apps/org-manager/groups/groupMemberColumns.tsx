import type { OrganizationGroupMember } from "@tearleads/client-sdk";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import { getOrgManagerPolicyRoleLabel, ORG_MANAGER_LABELS } from "../labels";

import type { OrgManagerCell } from "../tables/OrgManagerTable";
import { defineOrgManagerTableColumns } from "../tables/orgManagerTableColumns";

export type GroupMemberColumnId = "user" | "role" | "status";

// The user column takes the spare width; the reader can drag the edges
// between it and the sized columns, as in Explorer's item list.
export const GROUP_MEMBER_TABLE_COLUMNS =
  defineOrgManagerTableColumns<GroupMemberColumnId>({
    dataColumns: [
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
    ],
    pinnedColumnIds: ["user"],
    storageKey: "tearleads.org-manager.group-members:hidden-columns",
  });

export const GROUP_MEMBER_COLUMN_WIDTHS_STORAGE_KEY =
  "tearleads.org-manager.group-members:column-widths";

export interface GroupMemberCellParams {
  label: string;
  member: OrganizationGroupMember;
  ownerProtected: boolean;
  removing: boolean;
}

export function getGroupMemberCell(
  columnId: GroupMemberColumnId,
  { label, member, ownerProtected, removing }: GroupMemberCellParams,
): OrgManagerCell {
  switch (columnId) {
    case "user":
      return { text: label, title: member.userId };
    case "role":
      return { text: getOrgManagerPolicyRoleLabel(member.role) };
    case "status":
      // A removal in flight outranks the owner note: the owner is never
      // removable, so the two do not meet in practice. The progress keeps its
      // live status role on a phone, so it is content rather than text.
      if (removing) {
        return {
          content: (
            <MiniAppStatus as="span" busy>
              {ORG_MANAGER_LABELS.removingMember}
            </MiniAppStatus>
          ),
        };
      }
      return ownerProtected
        ? {
            text: ORG_MANAGER_LABELS.personalOrganizationOwner,
            title: ORG_MANAGER_LABELS.personalOrganizationOwnerProtection,
          }
        : null;
  }
}
