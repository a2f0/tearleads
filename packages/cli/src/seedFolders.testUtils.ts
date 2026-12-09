import { expect } from "bun:test";
import {
  appendNoteAddition,
  type ContinuityFolder,
  continuityFolders,
} from "@tearleads/app-domain/continuity";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import type { Tearleads } from "@tearleads/client-sdk";
import type { loadFolderTree } from "./folderTree";

type FolderNodes = Awaited<ReturnType<typeof loadFolderTree>>["nodes"];
type FolderFile = ReturnType<typeof continuityFolders>[number]["files"][number];

function flattenFolders(
  folders: readonly ContinuityFolder[],
): readonly ContinuityFolder[] {
  return folders.flatMap((folder) => [
    folder,
    ...flattenFolders(folder.folders),
  ]);
}

function subtreeTotals(folders: readonly ContinuityFolder[]) {
  const flat = flattenFolders(folders);
  return {
    folders: flat.length,
    notes: flat.reduce((sum, item) => sum + item.notes.length, 0),
    files: flat.reduce((sum, item) => sum + item.files.length, 0),
    calendars: flat.reduce((sum, item) => sum + item.calendars.length, 0),
    grants: flat.reduce((sum, item) => sum + item.grants.length, 0),
  };
}

export async function familyFixture() {
  const { spec } = await loadContinuityAssets();
  const folders = continuityFolders(spec);
  const flat = flattenFolders(folders);
  const [family, album] = folders;
  const [note] = family?.notes ?? [];
  const [calendar] = family?.calendars ?? [];
  if (!family || !note || note.additions.length === 0 || !calendar || !album) {
    throw new Error(
      "The pinned dataset needs a shared Family folder with a note and calendar plus a Family Photos album.",
    );
  }
  const expectedText = note.additions.reduce(
    (text, { text: line }) => appendNoteAddition(text, line) ?? text,
    note.document.text ?? "",
  );
  const allNotes = flat.flatMap((folder) => folder.notes);
  const noteAdditions = allNotes.reduce(
    (sum, item) => sum + item.additions.length,
    0,
  );
  const otherNoteAdditions = noteAdditions - note.additions.length;
  const otherNoteAuthors = new Set(
    allNotes
      .filter((item) => item !== note)
      .flatMap(({ additions }) => additions.map(({ author }) => author)),
  );
  const records = family.files.filter(({ additions }) => additions.length > 0);
  const allRecords = flat.flatMap((folder) =>
    folder.files.filter(({ additions }) => additions.length > 0),
  );
  const edits = allRecords.reduce(
    (sum, file) => sum + file.additions.length,
    0,
  );
  if (edits === 0) {
    throw new Error("The pinned dataset needs a Family file members add to.");
  }
  const fileAuthors = new Set(
    allRecords.flatMap(({ additions }) =>
      additions.map(({ author }) => author),
    ),
  );
  const remainingAuthors = new Set([...fileAuthors, ...otherNoteAuthors]);
  const authors = new Set([
    ...note.additions.map(({ author }) => author),
    ...remainingAuthors,
  ]);
  if (authors.size >= noteAdditions + edits) {
    throw new Error("The pinned dataset needs a member who adds twice.");
  }
  const totals = subtreeTotals(folders);
  const withoutFamilyTotals = subtreeTotals(
    folders.filter((item) => item !== family),
  );
  return {
    album,
    authors,
    calendar,
    edits,
    expectedText,
    family,
    note,
    noteAdditions,
    otherNoteAdditions,
    records,
    remainingAuthors,
    totals,
    withoutFamilyTotals,
  };
}

export function childFolder(
  nodes: FolderNodes,
  parentId: string,
  name: string,
) {
  const matches = nodes.filter(
    (node) => node.parentId === parentId && node.name === name,
  );
  expect(matches).toHaveLength(1);
  return matches[0]?.id ?? "";
}

/** All documents in `folderId`, deduplicated by local id, synced, and opened. */
export async function readFolderDocuments(sdk: Tearleads, folderId: string) {
  const rows = new Map<
    string,
    NonNullable<
      Awaited<
        ReturnType<typeof sdk.containerContents.discoverContainerDocuments>
      >
    >[number]
  >();
  for (;;) {
    const batch =
      await sdk.containerContents.discoverContainerDocuments(folderId);
    if (!batch?.length) break;
    for (const row of batch) rows.set(row.id, row);
  }
  const opened = [];
  for (const row of rows.values()) {
    if (!row.documentId) continue;
    const store = sdk.containerContents.documentLinks().openDocument({
      containerId: folderId,
      localId: row.id,
      documentId: row.documentId,
    });
    expect(await store.ensureInitialized()).toBe(true);
    expect(await store.requestRemoteSyncAndWait()).toBe(true);
    opened.push({ row, snapshot: store.getSnapshot() });
  }
  return opened;
}

/**
 * Each file members add to holds the owner's content and every member's, and
 * its uploads are signed by the owner (`userId`) and each of those members.
 */
export async function expectFolderRecords(
  sdk: Tearleads,
  userId: string,
  opened: Awaited<ReturnType<typeof readFolderDocuments>>,
  records: readonly FolderFile[],
) {
  for (const { document, additions } of records) {
    const found = opened.filter(
      ({ snapshot }) => snapshot.documentKind === document.kind,
    );
    expect(found).toHaveLength(1);
    const [record] = found;
    if (!record?.row.documentId) throw new Error(`Missing ${document.key}.`);
    const { snapshot } = record;
    expect(snapshot.fieldValidationIssues).toEqual([]);
    expect(snapshot.structuredFields).toMatchObject(
      Object.assign(
        { ...document.fields },
        ...additions.map(({ fields }) => fields ?? {}),
      ),
    );
    expect(snapshot.rows.map(({ fields }) => fields)).toEqual([
      ...(document.rows ?? []),
      ...additions.flatMap(({ rows }) => rows ?? []),
    ]);
    const attribution = await sdk.containerContents.loadDocumentEditAttribution(
      record.row.documentId,
    );
    const writers = new Set(
      attribution?.segments.map(({ writerUserId }) => writerUserId),
    );
    expect(writers.has(userId)).toBe(true);
    expect(writers.size).toBe(
      1 + new Set(additions.map(({ author }) => author)).size,
    );
    // A member's row is theirs: it names one of the document's other
    // writers as who created it.
    const memberRows = snapshot.rows.slice(document.rows?.length ?? 0);
    for (const { createdBy } of memberRows) {
      expect(createdBy).not.toBe(userId);
      expect(writers.has(createdBy)).toBe(true);
    }
  }
}

/** The folder's one note: its summary, synced text, and distinct writers. */
export async function readFolderNoteFromOpened(
  sdk: Tearleads,
  opened: Awaited<ReturnType<typeof readFolderDocuments>>,
) {
  const notes = opened.filter(
    ({ snapshot }) => snapshot.documentKind === "note",
  );
  expect(notes).toHaveLength(1);
  const [found] = notes;
  if (!found?.row.documentId) throw new Error("Missing the folder note.");
  const attribution = await sdk.containerContents.loadDocumentEditAttribution(
    found.row.documentId,
  );
  return {
    row: found.row,
    text: found.snapshot.text,
    writers: new Set(
      attribution?.segments.map(({ writerUserId }) => writerUserId),
    ),
  };
}

export async function readFolderNote(sdk: Tearleads, folderId: string) {
  return readFolderNoteFromOpened(
    sdk,
    await readFolderDocuments(sdk, folderId),
  );
}
