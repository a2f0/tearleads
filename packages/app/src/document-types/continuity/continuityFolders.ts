import {
  resolveSeedCalendarDocument,
  type SeedCalendarDateOptions,
} from "./seedCalendar";
import { type SeedDocument, seedFileDocument } from "./seedDocuments";
import type { SeedFolderAccess, SeedNoteAddition, SeedSpec } from "./seedTypes";

export interface ContinuityFolderNote {
  /** The owner's note, written like any other fixture. */
  readonly document: SeedDocument;
  /** Lines group members append as themselves, in order. */
  readonly additions: readonly SeedNoteAddition[];
}

export interface ContinuityFolder {
  readonly name: string;
  readonly grants: readonly {
    readonly group: string;
    readonly access: SeedFolderAccess;
  }[];
  readonly notes: readonly ContinuityFolderNote[];
  readonly files: readonly SeedDocument[];
  readonly calendars: readonly SeedDocument[];
}

/** The dataset's folders, each note, file, and calendar keyed by position. */
export function continuityFolders(
  spec: SeedSpec,
  calendarOptions?: SeedCalendarDateOptions,
): ContinuityFolder[] {
  return (spec.folders ?? []).map((folder, folderIndex) => ({
    name: folder.name,
    grants: folder.grants ?? [],
    notes: (folder.notes ?? []).map((note, noteIndex) => ({
      document: {
        key: `folder/${folderIndex}/note/${noteIndex}`,
        kind: "note",
        text: note.text,
        attachments: [],
      },
      additions: note.additions ?? [],
    })),
    files: (folder.files ?? []).map((file, fileIndex) =>
      seedFileDocument(file, `folder/${folderIndex}/file/${fileIndex}`),
    ),
    calendars: (folder.calendars ?? []).map((calendar, calendarIndex) =>
      resolveSeedCalendarDocument(
        calendar,
        `folder/${folderIndex}/calendar/${calendarIndex}`,
        calendarOptions,
      ),
    ),
  }));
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
