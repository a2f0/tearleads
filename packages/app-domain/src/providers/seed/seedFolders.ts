import type { DocumentStore } from "@tearleads/client-sdk";
import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import {
  appendNoteAddition,
  type ContinuityFolder,
  pendingFileAddition,
} from "../../document-types/continuity/continuityFolders";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import {
  type SeedRun,
  seedContinuityDocument,
  seedDocumentIds,
} from "./seedDocument";
import { resolveSeedFolder } from "./seedFolderTarget";
import { editAsMember, type FolderRoster } from "./seedMemberEdits";
import type { SeedSession } from "./seedSession";

/**
 * Progress hooks for hosts that show it, called in order for each dataset
 * folder. The CLI traces spans instead and passes none.
 */
export interface SeedFolderHooks {
  /** Before the seed's folder for `folder` resolves. */
  readonly folderStarted?: ((folder: ContinuityFolder) => void) | undefined;
  /**
   * Once the seed's folder resolved and before its documents are written;
   * `folderId` is null when the user moved the folder out of the root.
   */
  readonly folderResolved?:
    | ((folder: ContinuityFolder, folderId: string | null) => Promise<void>)
    | undefined;
  /** After everything for `folder`, including members' additions. */
  readonly folderFinished?: ((folder: ContinuityFolder) => void) | undefined;
  readonly documentStarted?: ((key: string) => void) | undefined;
  readonly documentFinished?: (() => void) | undefined;
  /** Before a member signs in to make one of their additions. */
  readonly additionStarted?:
    | ((author: string, key: string) => void)
    | undefined;
  readonly additionFinished?: (() => void) | undefined;
}

/** A written note, the folder it is in, and the lines it still lacks. */
type SeededNote = ContinuityFolder["notes"][number] & {
  readonly containerId: string;
};

type FileAddition = ContinuityFolder["files"][number]["additions"][number];

/** An addition a file still lacks, with the additions that follow it. */
interface PendingAddition {
  readonly addition: FileAddition;
  readonly later: readonly FileAddition[];
}

/** A written file, the folder it is in, and the additions it still lacks. */
interface SeededFile {
  readonly document: ContinuityFolder["files"][number]["document"];
  readonly containerId: string;
  readonly additions: readonly PendingAddition[];
}

export interface SeededFolders {
  readonly folders: number;
  readonly notes: number;
  readonly files: number;
  readonly calendars: number;
  readonly grants: number;
  /** Lines members added to notes in this run. */
  readonly additions: number;
  /** Additions members made to files in this run. */
  readonly edits: number;
  /** Notes and files moved out of their folder, whose additions were skipped. */
  readonly moved: number;
  /** Seed folders the user moved out of the root, left as they are. */
  readonly left: number;
}

/** Writes or resumes one folder document, between its progress hooks. */
async function writeFolderDocument(
  run: SeedRun,
  hooks: SeedFolderHooks,
  document: Parameters<typeof seedContinuityDocument>[1],
  folderId: string,
) {
  hooks.documentStarted?.(document.key);
  const seeded = await seedContinuityDocument(run, document, folderId);
  hooks.documentFinished?.();
  return seeded;
}

/** Has `author` make one addition to `target`, between its progress hooks. */
async function makeMemberAddition(
  run: SeedRun,
  roster: FolderRoster,
  hooks: SeedFolderHooks,
  target: Parameters<typeof editAsMember>[2],
  author: string,
  edit: (store: DocumentStore) => Promise<boolean>,
): Promise<boolean> {
  hooks.additionStarted?.(author, target.key);
  const made = await run.session.tracer.span(
    `add ${target.key} by ${author}`,
    () => editAsMember(run, roster, target, author, edit),
  );
  hooks.additionFinished?.();
  return made;
}

/** Grants each group its access, unless the group already holds it. */
async function grantFolder(
  session: SeedSession,
  folderId: string,
  grants: ContinuityFolder["grants"],
): Promise<number> {
  const { sdk } = session;
  const state = await sdk.organizations.loadDirectoryAndGroups();
  if (!state) throw new Error("Could not read the organization's groups.");
  const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
  let granted = 0;
  for (const { group: name, access } of grants) {
    // The group the roster seed made or reused: never a built-in group or one
    // whose name does not open.
    const groupId = state.groups.find(
      (group) =>
        !group.isBuiltin && !group.nameUnreadable && group.name === name,
    )?.groupId;
    if (!groupId) throw new Error(`The group ${name} does not exist.`);
    const held = async () =>
      (await sdk.organizations.loadGroupContainers(groupId))?.containers.some(
        (container) =>
          container.containerId === folderId &&
          // A write grant already covers read.
          (container.accessLevel === access ||
            (access === "read" && container.accessLevel === "write")),
      ) ?? false;
    if (await held()) continue;
    const shared = await tree.shareWithGroup(folderId, groupId, access, {
      expectedGroupName: name,
    });
    if (!shared) throw new Error(`Could not share the folder with ${name}.`);
    granted += 1;
  }
  session.assertNoFailures();
  return granted;
}

/** Appends the member's line to the note. False when the note has it. */
function appendLine(text: string) {
  return async (store: DocumentStore): Promise<boolean> => {
    const next = appendNoteAddition(store.getSnapshot().text, text);
    if (next === null) return false;
    await store.setText(next);
    return true;
  };
}

/** What a file holds that an addition is checked against. */
function fileContent(store: DocumentStore) {
  const { structuredFields, rows } = store.getSnapshot();
  return { fields: structuredFields, rows };
}

/**
 * Sets the member's fields and appends their rows. False when the file
 * already has them all; throws when the file would not take one.
 */
function applyFileAddition(
  file: SeededFile,
  { addition, later }: PendingAddition,
) {
  return async (store: DocumentStore): Promise<boolean> => {
    const { key, kind } = file.document;
    if (kind === "note") throw new Error(`${key} is a note, not a file.`);
    const pending = pendingFileAddition(fileContent(store), addition, later);
    if (pending === null) return false;
    if (Object.keys(pending.fields).length > 0) {
      await store.setStructuredFields(kind, pending.fields);
    }
    for (const row of pending.rows) await store.addRow(row);
    // A file that is not writable yet refuses a change without an error.
    if (pendingFileAddition(fileContent(store), addition, later) !== null) {
      throw new Error(`${addition.author} could not add to ${key}.`);
    }
    return true;
  };
}

/**
 * Writes the folder's notes, each with the additions its owner does not see
 * yet: lines members added in an earlier run need no member to sign in.
 */
async function seedFolderNotes(
  run: SeedRun,
  hooks: SeedFolderHooks,
  folderId: string,
  notes: ContinuityFolder["notes"],
): Promise<SeededNote[]> {
  const written = [];
  for (const note of notes) {
    const seeded = await writeFolderDocument(
      run,
      hooks,
      note.document,
      folderId,
    );
    if (seeded === "purged") continue;
    const { text } = seeded.store.getSnapshot();
    written.push({
      document: note.document,
      // The user may have moved the note out of the folder since.
      containerId: seeded.containerId,
      additions: note.additions.filter(
        (addition) => appendNoteAddition(text, addition.text) !== null,
      ),
    });
  }
  return written;
}

/** Each note's missing lines, appended by their members in order. */
async function addMemberLines(
  run: SeedRun,
  roster: FolderRoster,
  hooks: SeedFolderHooks,
  notes: readonly SeededNote[],
): Promise<number> {
  let added = 0;
  for (const { document, containerId, additions } of notes) {
    const { documentId } = await seedDocumentIds(run, document.key);
    for (const addition of additions) {
      const appended = await makeMemberAddition(
        run,
        roster,
        hooks,
        { folderId: containerId, documentId, key: document.key },
        addition.author,
        appendLine(addition.text),
      );
      if (appended) added += 1;
    }
  }
  return added;
}

/**
 * Writes the folder's files, each with the additions its owner does not see
 * yet, as `seedFolderNotes` does for lines.
 */
async function seedFolderFiles(
  run: SeedRun,
  hooks: SeedFolderHooks,
  folderId: string,
  files: ContinuityFolder["files"],
): Promise<SeededFile[]> {
  const written = [];
  for (const file of files) {
    const seeded = await writeFolderDocument(
      run,
      hooks,
      file.document,
      folderId,
    );
    if (seeded === "purged") continue;
    const content = fileContent(seeded.store);
    written.push({
      document: file.document,
      // The user may have moved the file out of the folder since.
      containerId: seeded.containerId,
      additions: file.additions
        .map((addition, index) => ({
          addition,
          later: file.additions.slice(index + 1),
        }))
        .filter(
          ({ addition, later }) =>
            pendingFileAddition(content, addition, later) !== null,
        ),
    });
  }
  return written;
}

/** Each file's missing additions, made by their members in order. */
async function addMemberEdits(
  run: SeedRun,
  roster: FolderRoster,
  hooks: SeedFolderHooks,
  files: readonly SeededFile[],
): Promise<number> {
  let added = 0;
  for (const file of files) {
    const { key } = file.document;
    const { documentId } = await seedDocumentIds(run, key);
    for (const pending of file.additions) {
      const edited = await makeMemberAddition(
        run,
        roster,
        hooks,
        { folderId: file.containerId, documentId, key },
        pending.addition.author,
        applyFileAddition(file, pending),
      );
      if (edited) added += 1;
    }
  }
  return added;
}

/**
 * Writes a folder's calendars into `folderId`, preserving any existing
 * placement on reruns and counting all non-purged items just as `notes` does.
 */
async function seedFolderDocuments(
  run: SeedRun,
  hooks: SeedFolderHooks,
  folderId: string,
  documents: ContinuityFolder["calendars"],
): Promise<number> {
  let written = 0;
  for (const document of documents) {
    const seeded = await writeFolderDocument(run, hooks, document, folderId);
    if (seeded !== "purged") written += 1;
  }
  return written;
}

/** Seeds one dataset folder and its nested children into the counts. */
async function seedFolder(
  run: SeedRun,
  folder: ContinuityFolder,
  roster: FolderRoster | null,
  hooks: SeedFolderHooks,
  count: { -readonly [K in keyof SeededFolders]: number },
  parentId = run.rootId,
): Promise<void> {
  const { tracer } = run.session;
  hooks.folderStarted?.(folder);
  try {
    const folderId = await tracer.span(`folder ${folder.name}`, () =>
      resolveSeedFolder(run, folder, parentId),
    );
    await hooks.folderResolved?.(folder, folderId);
    // The user moved the seed's folder out of its parent or to Trash: leave it,
    // its notes, its files, its calendars, its children, and its grants as they are.
    if (!folderId) {
      count.left += 1;
      return;
    }
    run.folders.add(folderId);
    count.folders += 1;
    // A document that exists stays where it is; a new one goes into the folder.
    const notes = await seedFolderNotes(run, hooks, folderId, folder.notes);
    count.notes += notes.length;
    const files = await seedFolderFiles(run, hooks, folderId, folder.files);
    count.files += files.length;
    count.calendars += await seedFolderDocuments(
      run,
      hooks,
      folderId,
      folder.calendars,
    );
    if (roster) {
      // Nested child folders inherit ancestor group grants server-side, so only
      // folders declaring explicit grants call `grantFolder`.
      if (folder.grants.length > 0) {
        count.grants += await tracer.span(`share ${folder.name}`, () =>
          grantFolder(run.session, folderId, folder.grants),
        );
      }
      const inFolder = ({ containerId }: { readonly containerId: string }) =>
        containerId === folderId;
      count.moved += [...notes, ...files].filter(
        (item) => !inFolder(item) && item.additions.length > 0,
      ).length;
      count.additions += await addMemberLines(
        run,
        roster,
        hooks,
        notes.filter(inFolder),
      );
      count.edits += await addMemberEdits(
        run,
        roster,
        hooks,
        files.filter(inFolder),
      );
    }
    for (const child of folder.folders) {
      await seedFolder(run, child, roster, hooks, count, folderId);
    }
  } finally {
    hooks.folderFinished?.(folder);
  }
}

/**
 * Makes each dataset folder under the root (and any nested child folders under
 * their parent) and writes its notes, files, and calendars. With the roster,
 * it also grants the folder's groups their access and has each member append
 * their lines to its notes and make their additions to its files. Idempotent:
 * a rerun finds each folder by the seed's id for it, keeps held grants, and
 * skips lines, fields, and rows a document already has. Only the seed's own
 * folder is shared: a note or file the user moved elsewhere stays private to
 * them, so its missing additions are skipped and counted. A seed folder the
 * user moved out of its parent is left whole with its subtree, and counted.
 */
export async function seedFolders(
  run: SeedRun,
  folders: readonly ContinuityFolder[],
  roster: FolderRoster | null,
  hooks: SeedFolderHooks = {},
): Promise<SeededFolders> {
  const count = {
    folders: 0,
    notes: 0,
    files: 0,
    calendars: 0,
    grants: 0,
    additions: 0,
    edits: 0,
    moved: 0,
    left: 0,
  };
  for (const folder of folders) {
    await seedFolder(run, folder, roster, hooks, count);
  }
  return count;
}
