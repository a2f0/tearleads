import {
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  type MiniAppColumnSet,
} from "../../../components/mini-app/MiniAppTable";

/*
 * Every Root table's columns, in one place: which the gear menu offers, which
 * start hidden, and where the reader's choice is kept. A column left out of
 * `toggleableColumnIds` is the row's name and always shows. Visibility is a
 * display preference of the device, as Explorer's is, not of an identity.
 *
 * A stored choice is the reader's complete hidden set, so hiding a column by
 * default here reaches only readers who have not opened that table's menu.
 */

const DATE = MINI_APP_TABLE_DATE_COLUMN_WIDTH;

export type RootIdentityColumnId =
  | "signing-key"
  | "user-id"
  | "registered"
  | "last-active"
  | "root";

export const ROOT_IDENTITY_COLUMNS: MiniAppColumnSet<RootIdentityColumnId> = {
  columns: [
    { id: "signing-key", label: "Signing Key" },
    { id: "user-id", label: "User ID" },
    { id: "registered", label: "Registered", width: DATE },
    { id: "last-active", label: "Last Active", width: DATE },
    { id: "root", label: "Root", width: "4rem" },
  ],
  // Last Active answers "is this identity in use"; the registration date is
  // on the identity's detail.
  defaultHiddenColumnIds: ["registered"],
  storageKey: "tearleads.root.identities:hidden-columns",
  toggleableColumnIds: ["user-id", "registered", "last-active", "root"],
};

export type RootOrganizationColumnId = "id" | "billing" | "created";

export const ROOT_ORGANIZATION_COLUMNS: MiniAppColumnSet<RootOrganizationColumnId> =
  {
    columns: [
      { id: "id", label: "Organization ID" },
      { id: "billing", label: "Billing", width: "7rem" },
      { id: "created", label: "Created", width: DATE },
    ],
    storageKey: "tearleads.root.organizations:hidden-columns",
    toggleableColumnIds: ["billing", "created"],
  };

export type RootAuditColumnId =
  | "when"
  | "operator"
  | "action"
  | "target"
  | "filter"
  | "ip";

export const ROOT_AUDIT_COLUMNS: MiniAppColumnSet<RootAuditColumnId> = {
  columns: [
    { id: "when", label: "When", width: DATE },
    { id: "operator", label: "Operator" },
    { id: "action", label: "Action" },
    { id: "target", label: "Target" },
    { id: "filter", label: "Filter" },
    { id: "ip", label: "IP", width: "9rem" },
  ],
  storageKey: "tearleads.root.audit:hidden-columns",
  toggleableColumnIds: ["operator", "action", "target", "filter", "ip"],
};

export type RootRosterColumnId =
  | "key"
  | "user"
  | "status"
  | "seat"
  | "sync"
  | "joined"
  | "disabled";

export const ROOT_ROSTER_COLUMNS: MiniAppColumnSet<RootRosterColumnId> = {
  columns: [
    { id: "key", label: "Signing Key" },
    { id: "user", label: "User ID" },
    { id: "status", label: "Roster", width: "6rem" },
    { id: "seat", label: "Seat", width: "4rem" },
    { id: "sync", label: "Sync", width: DATE },
    { id: "joined", label: "Joined", width: DATE },
    { id: "disabled", label: "Disabled", width: DATE },
  ],
  // Empty for every active member, which is most of a roster.
  defaultHiddenColumnIds: ["disabled"],
  storageKey: "tearleads.root.organization-roster:hidden-columns",
  toggleableColumnIds: ["user", "status", "seat", "sync", "joined", "disabled"],
};

export type RootSessionColumnId =
  | "last-active"
  | "last-ip"
  | "ips"
  | "created"
  | "signing-key";

// An operator reads where a session connected from, so the IP list stays; the
// session's own creation time and key are hidden as Identity Manager hides them.
export const ROOT_SESSION_COLUMNS: MiniAppColumnSet<RootSessionColumnId> = {
  columns: [
    { id: "last-active", label: "Last Active", width: DATE },
    { id: "last-ip", label: "Last IP", width: "9rem" },
    { id: "ips", label: "IPs" },
    { id: "created", label: "Created", width: DATE },
    { id: "signing-key", label: "Signing Key" },
  ],
  defaultHiddenColumnIds: ["created", "signing-key"],
  storageKey: "tearleads.root.identity-sessions:hidden-columns",
  toggleableColumnIds: ["last-ip", "ips", "created", "signing-key"],
};

export type RootMembershipColumnId =
  | "name"
  | "roster"
  | "seat"
  | "sync"
  | "billing"
  | "trial-ends"
  | "period-ends"
  | "seats";

export const ROOT_MEMBERSHIP_COLUMNS: MiniAppColumnSet<RootMembershipColumnId> =
  {
    columns: [
      { id: "name", label: "Organization" },
      { id: "roster", label: "Roster", width: "6rem" },
      { id: "seat", label: "Seat", width: "4rem" },
      { id: "sync", label: "Sync", width: DATE },
      { id: "billing", label: "Billing", width: "7rem" },
      { id: "trial-ends", label: "Trial Ends", width: DATE },
      { id: "period-ends", label: "Period Ends", width: DATE },
      { id: "seats", label: "Seats", width: "4rem" },
    ],
    // Billing dates belong to the organization; its detail shows them.
    defaultHiddenColumnIds: ["trial-ends", "period-ends"],
    storageKey: "tearleads.root.identity-organizations:hidden-columns",
    toggleableColumnIds: [
      "roster",
      "seat",
      "sync",
      "billing",
      "trial-ends",
      "period-ends",
      "seats",
    ],
  };

export type RootDataUsageColumnId = "id" | "documents" | "blobs" | "total";

export const ROOT_DATA_USAGE_COLUMNS: MiniAppColumnSet<RootDataUsageColumnId> =
  {
    columns: [
      { id: "id", label: "Organization ID" },
      { id: "documents", label: "Documents", width: "8rem" },
      { id: "blobs", label: "Files", width: "8rem" },
      { id: "total", label: "Total usage", width: "8rem" },
    ],
    storageKey: "tearleads.root.data-usage:hidden-columns",
    toggleableColumnIds: ["documents", "blobs", "total"],
  };

export type RootDocumentUpdateCountColumnId = "document" | "stored" | "actual";

export const ROOT_DOCUMENT_UPDATE_COUNT_COLUMNS: MiniAppColumnSet<RootDocumentUpdateCountColumnId> =
  {
    columns: [
      { id: "document", label: "Document ID" },
      { id: "stored", label: "Stored count", width: "8rem" },
      { id: "actual", label: "Actual count", width: "8rem" },
    ],
    storageKey:
      "tearleads.root.ops-health.document-update-counts:hidden-columns",
    toggleableColumnIds: ["stored", "actual"],
  };
