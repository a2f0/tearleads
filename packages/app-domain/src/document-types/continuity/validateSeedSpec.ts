import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS,
} from "../projectors";
import {
  distinct,
  nonEmptyString,
  optionalArray,
  record,
  strings,
} from "./seedSpecValues";
import type { SeedSpec } from "./seedTypes";
import { validSeedCalendars } from "./validateSeedCalendars";
import { validFolderIcon, validSeedFolders } from "./validateSeedFolders";

// Rows are tracker readings, service/intake logs, calendar events, to-do
// items, .env variables, or a passcode's extra attributes.
const ROW_KINDS = new Set([
  "weight",
  "blood_pressure",
  "passcode",
  "calendar",
  "todo_list",
  "env_file",
  "medication",
  "vehicle",
]);

function attachment(value: unknown): boolean {
  if (!record(value)) return false;
  const { file, mimeType, slot, avatar } = value;
  return (
    typeof file === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(file) &&
    typeof mimeType === "string" &&
    mimeType.length > 0 &&
    (slot === undefined || (typeof slot === "string" && slot.length > 0)) &&
    (avatar === undefined || avatar === true)
  );
}

// At most one avatar, and only a photo in its kind's photo gallery slot.
function validAvatar(kind: unknown, attachments: readonly unknown[]): boolean {
  const avatars = attachments.flatMap((item) => {
    if (!record(item)) return [];
    const { avatar, slot, mimeType } = item;
    return avatar === true ? [{ slot, mimeType }] : [];
  });
  if (avatars.length === 0) return true;
  const photos = APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.find(
    (definition) => definition.kind === kind,
  )?.photos;
  const [avatar] = avatars;
  return (
    avatars.length === 1 &&
    photos !== undefined &&
    avatar?.slot === photos.slotId &&
    typeof avatar.mimeType === "string" &&
    avatar.mimeType.startsWith("image/")
  );
}

const TEXT_KINDS = new Set(["json_file"]);

const TODO_OFFSET_RE = /^-?(0|[1-9][0-9]*)$/u;

function validTodoRowEntry(
  row: Record<string, unknown>,
  declaredIds: Set<string>,
  knownAssigneeIds: ReadonlySet<unknown>,
): boolean {
  const { assigneeContact, dueOffsetDays, id, parentRef } = row;
  if (
    dueOffsetDays !== undefined &&
    (typeof dueOffsetDays !== "string" ||
      !TODO_OFFSET_RE.test(dueOffsetDays) ||
      Math.abs(Number(dueOffsetDays)) > 36_500)
  ) {
    return false;
  }
  if (assigneeContact !== undefined && !knownAssigneeIds.has(assigneeContact)) {
    return false;
  }
  if (
    parentRef !== undefined &&
    (typeof parentRef !== "string" || !declaredIds.has(parentRef))
  ) {
    return false;
  }
  if (id !== undefined) {
    if (typeof id !== "string" || id.trim().length === 0 || id === parentRef) {
      return false;
    }
    if (declaredIds.has(id)) return false;
    declaredIds.add(id);
  }
  return true;
}

function validTodoListFileRows(
  rows: unknown,
  additions: unknown,
  knownAssigneeIds: ReadonlySet<unknown>,
): boolean {
  const declaredIds = new Set<string>();
  const checkRows = (candidate: unknown): boolean =>
    optionalArray(
      candidate,
      (row) =>
        record(row) && validTodoRowEntry(row, declaredIds, knownAssigneeIds),
    );
  if (!checkRows(rows)) return false;
  return optionalArray(additions, (addition) => {
    if (!record(addition)) return false;
    const { rows: addRows } = addition;
    return checkRows(addRows);
  });
}

function validSeedFile(
  value: unknown,
  knownAssigneeIds?: ReadonlySet<unknown>,
): boolean {
  if (!record(value)) return false;
  const { attachments, favorite, fields, id, kind, rows, text } = value;
  const baseValid =
    (id === undefined || nonEmptyString(id)) &&
    (favorite === undefined || favorite === true) &&
    APP_DOCUMENT_PROJECTOR_DEFINITIONS.some(
      (definition) => definition.kind === kind,
    ) &&
    kind !== "note" &&
    (fields === undefined || strings(fields)) &&
    Array.isArray(attachments) &&
    attachments.every(attachment) &&
    validAvatar(kind, attachments) &&
    optionalArray(rows, strings) &&
    (rows === undefined || ROW_KINDS.has(String(kind))) &&
    (text === undefined ||
      (typeof text === "string" && TEXT_KINDS.has(String(kind))));
  if (!baseValid) return false;
  if (kind === "todo_list" && knownAssigneeIds) {
    return validTodoListFileRows(rows, undefined, knownAssigneeIds);
  }
  return true;
}

function validContact(item: unknown): boolean {
  if (!record(item)) return false;
  const { avatar, fields, id, photos, rows } = item;
  return (
    nonEmptyString(id) &&
    strings(fields) &&
    (avatar === undefined || attachment(avatar)) &&
    optionalArray(photos, attachment) &&
    optionalArray(rows, (row) => {
      if (!record(row) || !strings(row)) return false;
      const { recordType } = row;
      return nonEmptyString(recordType);
    })
  );
}

function validNote(item: unknown): boolean {
  if (!record(item)) return false;
  const { attachments, favorite, id, text } = item;
  return (
    (id === undefined || nonEmptyString(id)) &&
    (favorite === undefined || favorite === true) &&
    optionalArray(attachments, attachment) &&
    typeof text === "string" &&
    text.length > 0
  );
}

function validTrash(
  trash: unknown,
  knownAssigneeIds: ReadonlySet<unknown>,
): boolean {
  if (trash === undefined) return true;
  if (!record(trash)) return false;
  const { files, notes } = trash;
  return (
    optionalArray(notes, validNote) &&
    optionalArray(files, (file) => validSeedFile(file, knownAssigneeIds))
  );
}

const SHARE_ACCESS = new Set(["read", "write"]);

const EMPTY_ASSIGNEES: ReadonlySet<unknown> = new Set();

function validExternalShares(
  shares: unknown,
  groupedContactIds: ReadonlySet<unknown>,
): boolean {
  return (
    optionalArray(shares, (share) => {
      if (!record(share)) return false;
      const { folders, organizationName, owner } = share;
      return (
        groupedContactIds.has(owner) &&
        typeof organizationName === "string" &&
        organizationName.trim().length > 0 &&
        Array.isArray(folders) &&
        folders.length > 0 &&
        distinct(
          folders.map((folder) => {
            if (!record(folder)) return undefined;
            const { name } = folder;
            return name;
          }),
        ) &&
        folders.every((folder) => {
          if (!record(folder)) return false;
          const { access, calendars, files, icon, name, notes } = folder;
          return (
            nonEmptyString(name) &&
            name.trim() === name &&
            !name.includes("/") &&
            validFolderIcon(icon) &&
            SHARE_ACCESS.has(String(access)) &&
            optionalArray(notes, validNote) &&
            optionalArray(files, (file) =>
              validSeedFile(file, EMPTY_ASSIGNEES),
            ) &&
            validSeedCalendars(calendars)
          );
        })
      );
    }) &&
    (!Array.isArray(shares) ||
      (distinct(
        shares.map((s) => {
          if (!record(s)) return undefined;
          const { owner } = s;
          return owner;
        }),
      ) &&
        distinct(
          shares.map((s) => {
            if (!record(s)) return undefined;
            const { organizationName } = s;
            return organizationName;
          }),
        )))
  );
}

// Every organization already has these built-in groups.
const BUILT_IN_GROUP_NAMES = new Set(["admins", "members"]);

// Each group names existing contacts with a first and last name, once each, and
// no two groups share a name or take a built-in group's. Members are admitted
// under those names, so a nameless member must fail here, before the seed
// writes anything.
function validGroups(groups: unknown, contactIds: ReadonlySet<unknown>) {
  return (
    optionalArray(groups, (item) => {
      if (!record(item)) return false;
      const { name, members } = item;
      return (
        nonEmptyString(name) &&
        !BUILT_IN_GROUP_NAMES.has(name.trim().toLowerCase()) &&
        Array.isArray(members) &&
        distinct(members) &&
        members.every((member) => contactIds.has(member))
      );
    }) &&
    (!Array.isArray(groups) ||
      distinct(groups.map(({ name }: { name?: unknown }) => name)))
  );
}

function addUniqueItemIds(items: unknown, out: Set<unknown>): boolean {
  if (!Array.isArray(items)) return true;
  for (const item of items) {
    if (!record(item)) continue;
    const { id } = item;
    if (nonEmptyString(id)) {
      if (out.has(id)) return false;
      out.add(id);
    }
  }
  return true;
}

function collectUniqueFolderItemIds(
  folders: unknown,
  out: Set<unknown>,
): boolean {
  if (!Array.isArray(folders)) return true;
  for (const folder of folders) {
    if (!record(folder)) continue;
    const { files, folders: children, notes } = folder;
    if (
      !addUniqueItemIds(notes, out) ||
      !addUniqueItemIds(files, out) ||
      !collectUniqueFolderItemIds(children, out)
    ) {
      return false;
    }
  }
  return true;
}

function collectLinkableIds(
  value: Record<string, unknown>,
): Set<unknown> | null {
  const out = new Set<unknown>();
  const { contacts, files, folders, notes, owner } = value;
  if (record(owner)) {
    const { id } = owner;
    if (nonEmptyString(id)) out.add(id);
  }
  if (
    !addUniqueItemIds(contacts, out) ||
    !addUniqueItemIds(notes, out) ||
    !addUniqueItemIds(files, out) ||
    !collectUniqueFolderItemIds(folders, out)
  ) {
    return null;
  }
  return out;
}

function collectGroupedContactIds(groupList: readonly unknown[]): Set<unknown> {
  const ids = new Set<unknown>();
  for (const group of groupList) {
    if (!record(group)) continue;
    const { members } = group;
    if (!Array.isArray(members)) continue;
    for (const member of members) ids.add(member);
  }
  return ids;
}

function validAdmins(
  admins: unknown,
  namedContactIds: ReadonlySet<unknown>,
  ownerId: string | undefined,
): boolean {
  if (admins === undefined) return true;
  return (
    Array.isArray(admins) &&
    admins.length > 0 &&
    distinct(admins) &&
    admins.every((admin) => admin !== ownerId && namedContactIds.has(admin))
  );
}

function validateSeedHeader(value: Record<string, unknown>): void {
  const { identitySeedPhrase, organizationName, schemaVersion } = value;
  if (schemaVersion !== 10 || !nonEmptyString(identitySeedPhrase))
    throw new Error(
      "Unsupported or invalid Continuity seed: expected schemaVersion 10 and an identity seed phrase",
    );
  if (
    organizationName !== undefined &&
    (typeof organizationName !== "string" ||
      organizationName.trim().length === 0)
  ) {
    throw new Error("Invalid Continuity seed organizationName");
  }
}

function ownerIdOf(owner: unknown): string | undefined {
  if (!record(owner)) return undefined;
  const { id } = owner;
  return nonEmptyString(id) ? id : undefined;
}

export function validateSeedSpec(value: unknown): asserts value is SeedSpec {
  if (!record(value)) throw new Error("Invalid Continuity seed object");
  validateSeedHeader(value);
  const {
    admins,
    contacts,
    externalShares,
    files,
    folders,
    groups,
    notes,
    owner,
    trash,
  } = value;
  if (
    (owner !== undefined && !validContact(owner)) ||
    !optionalArray(contacts, validContact) ||
    !optionalArray(notes, validNote)
  )
    throw new Error("Invalid seed contacts or notes");
  const contactList: ReadonlyArray<{
    readonly fields: {
      readonly firstName?: unknown;
      readonly lastName?: unknown;
    };
    readonly id: unknown;
  }> = Array.isArray(contacts) ? contacts : [];
  const contactIds = contactList.map(({ id }) => id);
  const knownAssigneeIds = new Set<unknown>(contactIds);
  const ownerId = ownerIdOf(owner);
  if (ownerId) knownAssigneeIds.add(ownerId);
  if (!optionalArray(files, (file) => validSeedFile(file, knownAssigneeIds)))
    throw new Error("Invalid seed document, attachment, or tracker rows");
  const namedContactIds = new Set(
    contactList
      .filter(
        ({ fields }) =>
          nonEmptyString(fields.firstName) && nonEmptyString(fields.lastName),
      )
      .map(({ id }) => id),
  );
  if (
    !distinct(contactIds) ||
    !validGroups(groups, namedContactIds) ||
    !validAdmins(admins, namedContactIds, ownerId)
  )
    throw new Error("Invalid seed contact ids, groups, or admins");
  const groupList = Array.isArray(groups) ? groups : [];
  const adminIds = new Set<unknown>(Array.isArray(admins) ? admins : []);
  const linkableIds = collectLinkableIds(value);
  if (!linkableIds) {
    throw new Error("Duplicate Continuity seed symbolic document id");
  }
  if (
    !validSeedFolders(folders, groupList, {
      adminIds,
      attachment,
      file: (file) => validSeedFile(file, knownAssigneeIds),
      linkableIds,
      namedContactIds,
      ownerId,
      rows: (kind) => ROW_KINDS.has(String(kind)),
      todoRows: (rows, additions) =>
        validTodoListFileRows(rows, additions, knownAssigneeIds),
    })
  )
    throw new Error("Invalid seed folders, grants, files, calendars, or notes");
  const groupedContactIds = collectGroupedContactIds(groupList);
  if (
    !validTrash(trash, knownAssigneeIds) ||
    !validExternalShares(externalShares, groupedContactIds)
  )
    throw new Error("Invalid seed trash or external shares");
}
