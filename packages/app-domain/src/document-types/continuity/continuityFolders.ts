import {
  resolveSeedCalendarDocument,
  type SeedCalendarDateOptions,
} from "./seedCalendar";
import {
  type SeedDocument,
  seedFileDocument,
  seedFileRows,
} from "./seedDocuments";
import type {
  SeedFileAddition,
  SeedFolder,
  SeedFolderAccess,
  SeedNoteAddition,
  SeedSpec,
} from "./seedTypes";

export interface ContinuityFolderNote {
  /** The owner's note, written like any other fixture. */
  readonly document: SeedDocument;
  /** Lines group members append as themselves, in order. */
  readonly additions: readonly SeedNoteAddition[];
}

export interface ContinuityFolderFile {
  /** The owner's file, written like any other fixture. */
  readonly document: SeedDocument;
  /** Fields and rows group members add as themselves, in order. */
  readonly additions: readonly SeedFileAddition[];
}

export interface ContinuityFolder {
  readonly name: string;
  readonly grants: readonly {
    readonly group: string;
    readonly access: SeedFolderAccess;
  }[];
  readonly notes: readonly ContinuityFolderNote[];
  readonly files: readonly ContinuityFolderFile[];
  readonly calendars: readonly SeedDocument[];
  readonly folders: readonly ContinuityFolder[];
}

function mapContinuityFolders(
  folders: readonly SeedFolder[],
  prefix: string,
  calendarOptions?: SeedCalendarDateOptions,
): ContinuityFolder[] {
  return folders.map((folder, folderIndex) => {
    const folderPrefix = `${prefix}folder/${folderIndex}`;
    return {
      name: folder.name,
      grants: folder.grants ?? [],
      notes: (folder.notes ?? []).map((note, noteIndex) => ({
        document: {
          key: `${folderPrefix}/note/${noteIndex}`,
          kind: "note",
          text: note.text,
          attachments: [],
        },
        additions: note.additions ?? [],
      })),
      files: (folder.files ?? []).map(({ additions, ...file }, fileIndex) => ({
        document: seedFileDocument(file, `${folderPrefix}/file/${fileIndex}`),
        additions: (additions ?? []).map(({ author, fields, rows }) => ({
          author,
          ...(fields ? { fields } : {}),
          ...(rows ? { rows: seedFileRows(file.kind, rows) ?? [] } : {}),
        })),
      })),
      calendars: (folder.calendars ?? []).map((calendar, calendarIndex) =>
        resolveSeedCalendarDocument(
          calendar,
          `${folderPrefix}/calendar/${calendarIndex}`,
          calendarOptions,
        ),
      ),
      folders: mapContinuityFolders(
        folder.folders ?? [],
        `${folderPrefix}/`,
        calendarOptions,
      ),
    };
  });
}

/** The dataset's folders, each note, file, calendar, and child keyed by position. */
export function continuityFolders(
  spec: SeedSpec,
  calendarOptions?: SeedCalendarDateOptions,
): ContinuityFolder[] {
  return mapContinuityFolders(spec.folders ?? [], "", calendarOptions);
}

function containsLines(text: string, lines: readonly string[]): boolean {
  const existing = text.split("\n");
  return existing.some((_, start) =>
    lines.every((line, offset) => existing[start + offset] === line),
  );
}

/**
 * The note's text with `addition` appended on its own line, or null when its
 * lines are already in the note, so a rerun adds nothing twice and keeps
 * whatever else the note became.
 */
export function appendNoteAddition(
  text: string,
  addition: string,
): string | null {
  if (containsLines(text, addition.split("\n"))) return null;
  if (text.length === 0 || text.endsWith("\n")) return `${text}${addition}`;
  return `${text}\n${addition}`;
}

/**
 * What `addition` would still change in a file that holds `fields` and
 * `rows`: the fields that differ and the rows no stored row matches cell for
 * cell. Null when the file already has all of it, so a rerun adds nothing
 * twice and keeps whatever else the file became. `later` are the additions
 * that follow this one: a field one of them has since set to what the file
 * holds is done too, so a rerun does not put an overwritten value back.
 */
export function pendingFileAddition(
  current: {
    readonly fields: Readonly<Record<string, string>>;
    readonly rows: readonly {
      readonly fields: Readonly<Record<string, string>>;
    }[];
  },
  addition: Pick<SeedFileAddition, "fields" | "rows">,
  later: readonly Pick<SeedFileAddition, "fields">[] = [],
): {
  readonly fields: Readonly<Record<string, string>>;
  readonly rows: readonly Readonly<Record<string, string>>[];
} | null {
  const held = (key: string, value: string) =>
    current.fields[key] === value ||
    later.some(
      ({ fields }) =>
        fields?.[key] !== undefined && fields[key] === current.fields[key],
    );
  const fields = Object.fromEntries(
    Object.entries(addition.fields ?? {}).filter(
      ([key, value]) => !held(key, value),
    ),
  );
  const rows = (addition.rows ?? []).filter(
    (row) =>
      !current.rows.some((stored) =>
        Object.entries(row).every(
          ([cell, value]) => stored.fields[cell] === value,
        ),
      ),
  );
  return Object.keys(fields).length === 0 && rows.length === 0
    ? null
    : { fields, rows };
}
