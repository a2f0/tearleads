import type {
  EngineLocalPolicyHistoryGrantChange,
  EngineLocalPolicyHistoryGroupChange,
  EngineLocalPolicyHistoryMemberChange,
  EngineLocalPolicyHistoryPage,
} from "@tearleads/core/engine-wasm";
import type {
  OrganizationGroupPolicyHistory,
  OrganizationPolicyGroupChange,
  OrganizationPolicyHistory,
} from "../../client";
import { isPlainRecord, readRecordField } from "../engineRemoteWorkflow";

type HistoryEntry = OrganizationGroupPolicyHistory["entries"][number];
type MemberChange = HistoryEntry["changes"][number];
type GrantChange = NonNullable<
  OrganizationPolicyGroupChange["grantChanges"]
>[number];
type GroupDetailsStatus = NonNullable<
  OrganizationPolicyGroupChange["groupDetailsStatus"]
>;

type EngineRecord = Readonly<Record<string, unknown>>;

const MEMBER_CHANGES = ["added", "removed", "role_changed"] as const;
const GROUP_CHANGES = ["created", "updated", "deleted"] as const;
const GROUP_DETAILS_STATUSES = ["ready", "pending", "unavailable"] as const;
const ROLES = ["admin", "member"] as const;
const ACCESS_LEVELS = ["read", "write", "admin"] as const;

function pickOneOf<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw invalid(field);
  return match;
}

function invalid(field: string): Error {
  return new Error(`Policy history page has an invalid ${field}`);
}

function readString(record: EngineRecord, field: string): string {
  const value = readRecordField(record, field);
  if (typeof value !== "string" || value.length === 0) throw invalid(field);
  return value;
}

function readCount(record: EngineRecord, field: string): number {
  const value = readRecordField(record, field);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(field);
  }
  return value;
}

function readOneOf<T extends string>(
  record: EngineRecord,
  field: string,
  allowed: readonly T[],
): T {
  const value = readRecordField(record, field);
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw invalid(field);
  return match;
}

function readNullable<T>(
  record: EngineRecord,
  field: string,
  read: () => T,
): T | null {
  return readRecordField(record, field) === null ? null : read();
}

function readList<T>(
  record: EngineRecord,
  field: string,
  parse: (item: EngineRecord) => T,
): T[] {
  const value = readRecordField(record, field);
  if (!Array.isArray(value)) throw invalid(field);
  return value.map((item) => {
    if (!isPlainRecord(item)) throw invalid(field);
    return parse(item);
  });
}

function parseMemberChange(item: EngineRecord): MemberChange {
  const role = (field: string) =>
    readNullable(item, field, () => readOneOf(item, field, ROLES));
  return {
    changeType: readOneOf(item, "changeType", MEMBER_CHANGES),
    nextRole: role("nextRole"),
    previousRole: role("previousRole"),
    userId: readString(item, "userId"),
  };
}

function parseGrantChange(item: EngineRecord): GrantChange {
  const access = (field: string) =>
    readNullable(item, field, () => readOneOf(item, field, ACCESS_LEVELS));
  return {
    containerId: readString(item, "containerId"),
    nextAccess: access("nextAccess"),
    previousAccess: access("previousAccess"),
  };
}

function parseGroupChange(item: EngineRecord): OrganizationPolicyGroupChange {
  const count = (field: string) =>
    readNullable(item, field, () => readCount(item, field));
  const changes = readNullable(item, "changes", () =>
    readList(item, "changes", parseMemberChange),
  );
  const grantChanges = readNullable(item, "grantChanges", () =>
    readList(item, "grantChanges", parseGrantChange),
  );
  // A group's details are there as a whole or not at all.
  if ((changes === null) !== (grantChanges === null)) {
    throw invalid("grantChanges");
  }
  const rawStatus = readRecordField(item, "groupDetailsStatus");
  let groupDetailsStatus: GroupDetailsStatus | undefined;
  if (rawStatus !== undefined) {
    groupDetailsStatus = pickOneOf(
      rawStatus,
      "groupDetailsStatus",
      GROUP_DETAILS_STATUSES,
    );
    const expectsNull = groupDetailsStatus !== "ready";
    if ((changes === null) !== expectsNull) {
      throw invalid("groupDetailsStatus");
    }
  }
  return {
    changes,
    changeType: readOneOf(item, "changeType", GROUP_CHANGES),
    grantChanges,
    ...(groupDetailsStatus !== undefined ? { groupDetailsStatus } : {}),
    groupId: readString(item, "groupId"),
    keyEpoch: readCount(item, "keyEpoch"),
    previousKeyEpoch: count("previousKeyEpoch"),
    previousVersion: count("previousVersion"),
    version: readCount(item, "version"),
  };
}

function parseEntry(item: EngineRecord): HistoryEntry {
  return {
    changes: readList(item, "changes", parseMemberChange),
    createdAt: readString(item, "createdAt"),
    keyEpoch: readCount(item, "keyEpoch"),
    memberCount: readCount(item, "memberCount"),
    signedAt: readString(item, "signedAt"),
    signerUserId: readString(item, "signerUserId"),
    signerUserKeyFingerprint: readString(item, "signerUserKeyFingerprint"),
    stateHash: readString(item, "stateHash"),
    version: readCount(item, "version"),
  };
}

/** Whether the server gave no answer about the history, which is no error. */
function isUnavailable(page: EngineRecord): boolean {
  return readRecordField(page, "entries") === null;
}

function readNextBeforeVersion(page: EngineRecord): number | null {
  return readNullable(page, "nextBeforeVersion", () =>
    readCount(page, "nextBeforeVersion"),
  );
}

export function parseOrganizationPolicyHistoryPage(
  page: EngineRecord,
  organizationId: string,
): OrganizationPolicyHistory | null {
  if (isUnavailable(page)) return null;
  return {
    entries: readList(page, "entries", (item) => ({
      ...parseEntry(item),
      groupChanges: readNullable(item, "groupChanges", () =>
        readList(item, "groupChanges", parseGroupChange),
      ),
    })),
    nextBeforeVersion: readNextBeforeVersion(page),
    organizationId,
    principalId: organizationId,
    principalType: "organization",
  };
}

export function parseGroupPolicyHistoryPage(
  page: EngineRecord,
  organizationId: string,
  groupId: string,
): OrganizationGroupPolicyHistory | null {
  if (isUnavailable(page)) return null;
  return {
    entries: readList(page, "entries", parseEntry),
    groupId,
    nextBeforeVersion: readNextBeforeVersion(page),
    organizationId,
    principalId: groupId,
    principalType: "group",
  };
}

function mapLocalMemberChange(
  c: EngineLocalPolicyHistoryMemberChange,
): MemberChange {
  return {
    changeType: pickOneOf(c.changeType, "changeType", MEMBER_CHANGES),
    nextRole:
      c.nextRole === null ? null : pickOneOf(c.nextRole, "nextRole", ROLES),
    previousRole:
      c.previousRole === null
        ? null
        : pickOneOf(c.previousRole, "previousRole", ROLES),
    userId: c.userId,
  };
}

function mapLocalGrantChange(
  c: EngineLocalPolicyHistoryGrantChange,
): GrantChange {
  return {
    containerId: c.containerId,
    nextAccess:
      c.nextAccess === null
        ? null
        : pickOneOf(c.nextAccess, "nextAccess", ACCESS_LEVELS),
    previousAccess:
      c.previousAccess === null
        ? null
        : pickOneOf(c.previousAccess, "previousAccess", ACCESS_LEVELS),
  };
}

function mapLocalGroupChange(
  c: EngineLocalPolicyHistoryGroupChange,
): OrganizationPolicyGroupChange {
  const groupDetailsStatus = pickOneOf(
    c.groupDetailsStatus,
    "groupDetailsStatus",
    GROUP_DETAILS_STATUSES,
  );
  if ((c.changes === null) !== (c.grantChanges === null)) {
    throw invalid("grantChanges");
  }
  if ((c.changes === null) !== (groupDetailsStatus !== "ready")) {
    throw invalid("groupDetailsStatus");
  }
  return {
    ...c,
    changes: c.changes ? c.changes.map(mapLocalMemberChange) : null,
    changeType: pickOneOf(c.changeType, "changeType", GROUP_CHANGES),
    grantChanges: c.grantChanges
      ? c.grantChanges.map(mapLocalGrantChange)
      : null,
    groupDetailsStatus,
  };
}

export function mapLocalOrganizationPolicyHistoryPage(
  page: EngineLocalPolicyHistoryPage,
  organizationId: string,
): OrganizationPolicyHistory {
  return {
    entries: page.entries.map((entry) => ({
      ...entry,
      changes: entry.changes.map(mapLocalMemberChange),
      groupChanges: entry.groupChanges
        ? entry.groupChanges.map(mapLocalGroupChange)
        : null,
    })),
    isComplete: page.isComplete,
    nextBeforeVersion: page.nextBeforeVersion,
    organizationId,
    principalId: organizationId,
    principalType: "organization",
  };
}
