import {
  distinct,
  nonEmptyString,
  optionalArray,
  record,
  strings,
} from "./seedSpecValues";
import { validSeedCalendars } from "./validateSeedCalendars";

const FOLDER_ACCESS = new Set(["read", "write"]);

/** The contact ids of the groups a folder lets write, by group name. */
function writers(
  grants: readonly unknown[],
  groups: readonly unknown[],
): Set<unknown> {
  const writing = new Set(
    grants.flatMap((grant) => {
      if (!record(grant)) return [];
      const { access, group } = grant;
      return access === "write" ? [group] : [];
    }),
  );
  return new Set(
    groups.flatMap((group) => {
      if (!record(group)) return [];
      const { name, members } = group;
      return writing.has(name) && Array.isArray(members) ? members : [];
    }),
  );
}

function validGrants(grants: unknown, groupNames: ReadonlySet<unknown>) {
  return (
    optionalArray(grants, (grant) => {
      if (!record(grant)) return false;
      const { group, access } = grant;
      return groupNames.has(group) && FOLDER_ACCESS.has(String(access));
    }) &&
    (!Array.isArray(grants) ||
      distinct(grants.map(({ group }: { group?: unknown }) => group)))
  );
}

// A note's additions are written by members of a group that can write in its
// folder, so an addition by anyone else would fail only after the owner's
// writes; reject it before the seed writes anything. Each member adds one
// line, which is one change in the note's history.
function validNotes(
  notes: unknown,
  authors: ReadonlySet<unknown>,
  rules: SeedFileRules,
) {
  return optionalArray(notes, (note) => {
    if (!record(note)) return false;
    const { additions, attachments, favorite, id, text } = note;
    const added = new Set<unknown>();
    return (
      (id === undefined || nonEmptyString(id)) &&
      (favorite === undefined || favorite === true) &&
      optionalArray(attachments, rules.attachment) &&
      nonEmptyString(text) &&
      optionalArray(additions, (addition) => {
        if (!record(addition)) return false;
        const { author, text: line } = addition;
        if (added.has(author)) return false;
        added.add(author);
        return (
          authors.has(author) && nonEmptyString(line) && line.trim().length > 0
        );
      })
    );
  });
}

/** What the folder check needs to know about a file's kind. */
interface SeedFileRules {
  /** Whether an attachment entry on a note or file is valid. */
  readonly attachment: (value: unknown) => boolean;
  /** Whether the file itself, apart from its additions, is valid. */
  readonly file: (value: unknown) => boolean;
  /** Known symbolic document/contact IDs that may be referenced in `linkedDocuments`. */
  readonly linkableIds?: ReadonlySet<unknown> | undefined;
  /** Whether a file of this kind has rows. */
  readonly rows: (kind: unknown) => boolean;
  /** Optional `todo_list` row & addition validator (`id`, `parentRef`, `assigneeContact`, `dueOffsetDays`). */
  readonly todoRows?:
    | ((rows: unknown, additions: unknown) => boolean)
    | undefined;
}

/**
 * Whether no field returns to a value it held before, from the owner or an
 * earlier addition. A rerun reads a field that holds a later addition's value
 * as that addition having been made, which is only sound when each value a
 * field takes is new.
 */
function freshFieldValues(
  ownerFields: unknown,
  additions: readonly unknown[],
): boolean {
  const held = new Map<string, Set<unknown>>();
  const take = (fields: unknown) =>
    Object.entries(record(fields) ? fields : {}).every(([key, value]) => {
      const values = held.get(key) ?? new Set();
      held.set(key, values);
      return !values.has(value) && Boolean(values.add(value));
    });
  take(ownerFields);
  return additions.every((addition) => {
    if (!record(addition)) return true;
    const { fields } = addition;
    return take(fields);
  });
}

// A file's additions are written by members too, so they fail early for the
// same reason a note's do. Each one sets a field or appends a row; a member
// may add more than once, as each addition is its own change in the history.
function validFiles(
  files: unknown,
  authors: ReadonlySet<unknown>,
  rules: SeedFileRules,
) {
  return optionalArray(files, (file) => {
    if (!record(file) || !rules.file(file)) return false;
    const { additions, fields: ownerFields, kind, rows: ownerRows } = file;
    if (Array.isArray(additions) && !freshFieldValues(ownerFields, additions))
      return false;
    const additionsValid = optionalArray(additions, (addition) => {
      if (!record(addition)) return false;
      const { author, fields, rows } = addition;
      return (
        authors.has(author) &&
        (fields === undefined || strings(fields)) &&
        (rows === undefined || rules.rows(kind)) &&
        optionalArray(
          rows,
          (row) => record(row) && strings(row) && Object.keys(row).length > 0,
        ) &&
        ((record(fields) && Object.keys(fields).length > 0) ||
          (Array.isArray(rows) && rows.length > 0))
      );
    });
    if (!additionsValid) return false;
    if (kind === "todo_list" && rules.todoRows) {
      return rules.todoRows(ownerRows, additions);
    }
    return true;
  });
}

const MAX_FOLDER_ICON_ID_LENGTH = 96;
const THEME_ICON_ID_PATTERN = /^theme:[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export function validFolderIcon(icon: unknown): boolean {
  return (
    icon === undefined ||
    (typeof icon === "string" &&
      icon.length <= MAX_FOLDER_ICON_ID_LENGTH &&
      THEME_ICON_ID_PATTERN.test(icon))
  );
}

function validLinkedAndPrimary(
  linkedDocuments: unknown,
  primaryDocument: unknown,
  linkableIds: ReadonlySet<unknown> | undefined,
): boolean {
  let linkedSet: Set<unknown> | null = null;
  if (linkedDocuments !== undefined) {
    if (
      !Array.isArray(linkedDocuments) ||
      linkedDocuments.length === 0 ||
      !linkedDocuments.every(nonEmptyString) ||
      !distinct(linkedDocuments)
    ) {
      return false;
    }
    if (linkableIds && !linkedDocuments.every((id) => linkableIds.has(id))) {
      return false;
    }
    linkedSet = new Set(linkedDocuments);
  }
  if (primaryDocument !== undefined) {
    if (!nonEmptyString(primaryDocument)) return false;
    if (!linkedSet?.has(primaryDocument)) return false;
  }
  return true;
}

function validFolderLevel(
  folders: unknown,
  groups: readonly unknown[],
  groupNames: ReadonlySet<unknown>,
  inheritedAuthors: ReadonlySet<unknown>,
  rules: SeedFileRules,
): boolean {
  return (
    optionalArray(folders, (folder) => {
      if (!record(folder)) return false;
      const {
        calendars,
        favorite,
        files,
        folders: children,
        grants,
        icon,
        linkedDocuments,
        name,
        notes,
        primaryDocument,
      } = folder;
      const authors = new Set([
        ...inheritedAuthors,
        ...writers(Array.isArray(grants) ? grants : [], groups),
      ]);
      return (
        nonEmptyString(name) &&
        name.trim() === name &&
        !name.includes("/") &&
        validFolderIcon(icon) &&
        (favorite === undefined || favorite === true) &&
        validLinkedAndPrimary(
          linkedDocuments,
          primaryDocument,
          rules.linkableIds,
        ) &&
        validGrants(grants, groupNames) &&
        validNotes(notes, authors, rules) &&
        validFiles(files, authors, rules) &&
        validSeedCalendars(calendars, authors) &&
        validFolderLevel(children, groups, groupNames, authors, rules)
      );
    }) &&
    (!Array.isArray(folders) ||
      distinct(folders.map(({ name }: { name?: unknown }) => name)))
  );
}

/**
 * Folders have distinct plain names per parent; each grant names a seeded group
 * once, with read or write access; and each note or file addition's author is a
 * member of a group the folder (or an ancestor) grants write.
 */
export function validSeedFolders(
  folders: unknown,
  groups: readonly unknown[],
  rules: SeedFileRules,
): boolean {
  const groupNames = new Set(
    groups.flatMap((group) => {
      if (!record(group)) return [];
      const { name } = group;
      return [name];
    }),
  );
  return validFolderLevel(folders, groups, groupNames, new Set(), rules);
}
