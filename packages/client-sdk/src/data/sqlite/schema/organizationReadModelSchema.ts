import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/**
 * Cursor and lane-level fields for one locally projected organization: the
 * exact organization policy head, and the state hash of the reserved Members
 * group's membership head, which the group catalog does not list.
 */
export const organizationReadModelState = sqliteTable(
  "organization_read_model_state",
  {
    /** Organization this projection describes. */
    organizationId: text("organization_id").notNull(),
    /**
     * `nextCursor` of the last read-model page applied, shared by every
     * requester on this device. The next reconcile requests from it.
     */
    cursor: text("cursor").notNull(),
    /**
     * Id of the organization's encrypted profile document, from the
     * directory lane; null when the organization has none.
     */
    profileDocumentId: text("profile_document_id"),
    /** Id of the reserved Members group. */
    memberGroupId: text("member_group_id").notNull(),
    /** State hash of the Members group's delivered membership head. */
    memberGroupStateHash: text("member_group_state_hash").notNull(),
    /** State hash of the organization's current policy state. */
    organizationStateHash: text("organization_state_hash").notNull(),
    /** Version number of that policy state; genesis is `1`. */
    organizationStateVersion: integer("organization_state_version").notNull(),
    /** Key epoch of that policy state. */
    organizationKeyEpoch: integer("organization_key_epoch").notNull(),
    /**
     * Hex SHA-256 fingerprint of the organization's encapsulation public key
     * at that epoch.
     */
    organizationKeyFingerprint: text("organization_key_fingerprint").notNull(),
    /** Member count that policy state commits to. */
    organizationMemberCount: integer("organization_member_count").notNull(),
    /** ISO-8601 time this device last applied a page that changed the row. */
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.organizationId] })],
);

/** Requester-scoped fields that must not become organization-global state. */
export const organizationReadModelRequesters = sqliteTable(
  "organization_read_model_requesters",
  {
    /** Organization the requester read. */
    organizationId: text("organization_id").notNull(),
    /**
     * Local user whose responses this row tracks. Applying a directory lane
     * prunes the rows of other users it no longer lists as active.
     */
    userId: text("user_id").notNull(),
    /**
     * Whether the last applied response reported the user as an
     * organization admin.
     */
    isOrgAdmin: integer("is_org_admin", { mode: "boolean" }).notNull(),
    // The response cursor this requester last applied. The organization row's
    // cursor proves only that some requester applied shared lanes.
    appliedCursor: text("applied_cursor").notNull(),
    /** ISO-8601 time this device last applied a response for the user. */
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

/**
 * Normalized organization directory rows. `isSelf` is derived at read time.
 * Rows keep key fingerprints only; keys come from the trusted identity store.
 */
export const organizationReadModelDirectoryUsers = sqliteTable(
  "organization_read_model_directory_users",
  {
    /** Organization whose directory lists the user. */
    organizationId: text("organization_id").notNull(),
    /** Listed user. */
    userId: text("user_id").notNull(),
    /** Zero-based position in the served directory; reads sort by it. */
    sortOrder: integer("sort_order").notNull(),
    /** Hex SHA-256 fingerprint of the user's root signing public key. */
    signingKeyFingerprint: text("signing_key_fingerprint").notNull(),
    /** Hex SHA-256 fingerprint of the user's encapsulation public key. */
    encapsulationKeyFingerprint: text(
      "encapsulation_key_fingerprint",
    ).notNull(),
    /** True when this organization is the user's personal organization. */
    isPersonalOrganizationOwner: integer("is_personal_organization_owner", {
      mode: "boolean",
    }).notNull(),
    /** ISO-8601 creation time of the user's account. */
    createdAt: text("created_at").notNull(),
    /** Roster status: `active` or `disabled`. */
    status: text("status").notNull(),
    /** Id of the member's encrypted roster profile document, or null. */
    profileDocumentId: text("profile_document_id"),
    /** ISO-8601 time the user first appeared in the organization's roster. */
    joinedAt: text("joined_at").notNull(),
    /** ISO-8601 time the server last changed the roster entry. */
    updatedAt: text("updated_at").notNull(),
    /** ISO-8601 time the member was disabled; null while active. */
    disabledAt: text("disabled_at"),
    /**
     * User who disabled the member; null while active or when the server
     * recorded none.
     */
    disabledByUserId: text("disabled_by_user_id"),
    /**
     * A pending leave request, as JSON, kept only once its signature
     * verified.
     */
    leaveRequest: text("leave_request"),
    /** An administrator requires this member to sign in with two-factor. */
    twoFactorRequired: integer("two_factor_required", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

/**
 * Normalized visible organization group summaries. The state columns are the
 * group's exact policy head, all null for a stateless group.
 * `members_state_hash` is the state hash of the membership head delivered for
 * the group, null until the groupMemberships lane covers it.
 */
export const organizationReadModelGroups = sqliteTable(
  "organization_read_model_groups",
  {
    /** Organization that owns the group. */
    organizationId: text("organization_id").notNull(),
    /** Group id. */
    groupId: text("group_id").notNull(),
    /** Zero-based position in the served group catalog; reads sort by it. */
    sortOrder: integer("sort_order").notNull(),
    /**
     * Display name read from the group's verified current policy, or an
     * empty string until read. A local display cache, never sent to the
     * server.
     */
    name: text("name").notNull(),
    /** ISO-8601 time the server created the group. */
    createdAt: text("created_at").notNull(),
    /** True for the reserved Admins group. */
    isBuiltin: integer("is_builtin", { mode: "boolean" }).notNull(),
    /** State hash of the group's current policy state. */
    stateHash: text("state_hash"),
    /** Version number of that policy state. */
    stateVersion: integer("state_version"),
    /** Key epoch of that policy state. */
    keyEpoch: integer("key_epoch"),
    /**
     * Hex SHA-256 fingerprint of the group's encapsulation public key at
     * that epoch.
     */
    keyFingerprint: text("key_fingerprint"),
    /**
     * Member count that policy state commits to; the stored member rows
     * must match it.
     */
    memberCount: integer("member_count"),
    /** State hash of the membership head the groupMemberships lane bound. */
    membersStateHash: text("members_state_hash"),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.groupId] })],
);

/**
 * Direct users bound to the exact state of their group's membership head.
 * Public keys are not repeated here; the directory lane holds them per user.
 */
export const organizationReadModelGroupMembers = sqliteTable(
  "organization_read_model_group_members",
  {
    /** Organization that owns the group. */
    organizationId: text("organization_id").notNull(),
    /** Group the user directly belongs to. */
    groupId: text("group_id").notNull(),
    /** Member user. */
    userId: text("user_id").notNull(),
    /** Zero-based position in the group's served member list. */
    sortOrder: integer("sort_order").notNull(),
    /**
     * State hash of the membership head the row was delivered with; it must
     * match the head bound for the group.
     */
    stateHash: text("state_hash").notNull(),
    /** Member's role in the group: `member` or `admin`. */
    role: text("role").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationId, table.groupId, table.userId],
    }),
  ],
);

/**
 * Durable record of a server 403/404 for one requester's presentation
 * projection. Written before the revoked rows are purged so a purge failure
 * followed by an offline restart cannot serve the revoked projection; cleared
 * only by a successful authoritative reconcile for the same scope.
 */
export const organizationPresentationDenials = sqliteTable(
  "organization_presentation_denials",
  {
    /** Organization whose projection was denied. */
    organizationId: text("organization_id").notNull(),
    /** Local user the server denied. */
    requesterUserId: text("requester_user_id").notNull(),
    /**
     * Denied projection: `readModel` (the organization read model) or
     * `usage` (the data usage snapshot).
     */
    projection: text("projection").notNull(),
    /** ISO-8601 time of the latest denial for this scope. */
    deniedAt: text("denied_at").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.organizationId, table.requesterUserId, table.projection],
    }),
  ],
);

/** Whole-lane container grants used only by organization presentation reads. */
export const organizationReadModelContainerGrants = sqliteTable(
  "organization_read_model_container_grants",
  {
    /** Organization that owns the container. */
    organizationId: text("organization_id").notNull(),
    /** Container the grant applies to. */
    containerId: text("container_id").notNull(),
    /** Grant subject kind: `user` or `group`. */
    subjectType: text("subject_type").notNull(),
    /** Id of the granted user or group. */
    subjectId: text("subject_id").notNull(),
    /** Zero-based position in the served grants list; reads sort by it. */
    sortOrder: integer("sort_order").notNull(),
    /** Granted access: `read`, `write`, or `admin`. */
    accessLevel: text("access_level").notNull(),
    /** ISO-8601 creation time of the container. */
    createdAt: text("created_at").notNull(),
    /** The container's distance from its root container; roots are `0`. */
    depth: integer("depth").notNull(),
    /**
     * True for a built-in grant: Admins on the organization's root
     * container, or Admins or Members on its metadata container.
     */
    isBuiltin: integer("is_builtin", { mode: "boolean" }).notNull(),
    /** Epoch of the container's current access manifest. */
    metadataAccessEpoch: integer("metadata_access_epoch").notNull(),
    /** Content hash of the container's current access manifest. */
    metadataAccessStateHash: text("metadata_access_state_hash").notNull(),
    /**
     * Id of the container's metadata document named by that manifest; null
     * when it names none.
     */
    metadataDocumentId: text("metadata_document_id"),
    /** Parent container id; null for a root container. */
    parentId: text("parent_id"),
    /** ISO-8601 time the container's access manifest head last changed. */
    updatedAt: text("updated_at").notNull(),
    /** The granted user's id for a `user` subject; null for a group. */
    userId: text("user_id"),
    /**
     * Hex SHA-256 fingerprint of the granted user's root signing public key;
     * null for a group, or when the server knows no such user.
     */
    signingKeyFingerprint: text("signing_key_fingerprint"),
    /** The granted group's id for a `group` subject; null for a user. */
    groupId: text("group_id"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.organizationId,
        table.containerId,
        table.subjectType,
        table.subjectId,
      ],
    }),
  ],
);
