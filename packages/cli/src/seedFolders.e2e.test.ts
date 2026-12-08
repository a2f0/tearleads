import { beforeAll, expect, test } from "bun:test";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  appendNoteAddition,
  continuityDocuments,
  continuityFolders,
  continuityGroups,
} from "@tearleads/app-domain/continuity";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import {
  createSeedRun,
  resolveSeedAccount,
  seedContinuityDocument,
} from "@tearleads/app-domain/seed";
import {
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  type Tearleads,
} from "@tearleads/client-sdk";
import { serveCliTestApi } from "./cli.testUtils";
import { loadFolderTree } from "./folderTree";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { seedFolders } from "./seedFolders";
import {
  expectFolderRecords,
  readFolderDocuments,
} from "./seedFolders.testUtils";
import { memberRecoveryKey, seedRoster } from "./seedRoster";
import { type CliSession, withSession } from "./session";

type FolderNodes = Awaited<ReturnType<typeof loadFolderTree>>["nodes"];

let apiBaseUrl = "";
// Sign-ins during the folder step: each is a member signing in to add a line
// to a note or their fields and rows to a file.
let countSignIns = false;
let signIns = 0;

beforeAll(async () => {
  await initializeApiDatabase();
  const server = serveCliTestApi((request) => {
    if (countSignIns && new URL(request.url).pathname === "/auth/verify")
      signIns += 1;
    return routeApp.fetch(request);
  });
  apiBaseUrl = server.url.origin;
});

function asOwner<T>(
  recoveryKey: string,
  work: (session: CliSession) => Promise<T>,
) {
  return withSession(
    {
      apiBaseUrl,
      recoveryKey,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
    work,
  );
}

// The roster and folder steps of `seed --roster`, without the dataset's
// documents and their uploads, which the seed tests cover. Without
// `withRoster` the folder step runs as a plain `seed` does.
function seedFamily(
  recoveryKey: string,
  withRoster = true,
  referenceDate?: string,
) {
  return asOwner(recoveryKey, async (session) => {
    const { spec, datasetSha256, readAttachment } =
      await loadContinuityAssets();
    const account = await resolveSeedAccount(session, undefined);
    const { signingPrivateKey } = account;
    await seedRoster(session, {
      agreeToLegalTerms: async () => LEGAL_TERMS_VERSION,
      apiBaseUrl,
      groups: continuityGroups(spec),
      signingPrivateKey,
    });
    const run = createSeedRun(session, {
      rootId: account.rootId,
      signingPrivateKey,
      datasetSha256,
      readAttachment,
      folders: new Set(account.folders.map(({ id }) => id)),
    });
    signIns = 0;
    countSignIns = true;
    try {
      const roster = {
        apiBaseUrl,
        memberRecoveryKey: (contactId: string) =>
          memberRecoveryKey(signingPrivateKey, contactId),
      };
      const seeded = await seedFolders(
        run,
        continuityFolders(spec, referenceDate ? { referenceDate } : undefined),
        withRoster ? roster : null,
      );
      return { ...seeded, signIns };
    } finally {
      countSignIns = false;
    }
  });
}

async function familyFixture() {
  const { spec } = await loadContinuityAssets();
  const folders = continuityFolders(spec);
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
  // Each file addition is one member edit, made in its own sign-in.
  const records = family.files.filter(({ additions }) => additions.length > 0);
  const edits = records.reduce((sum, file) => sum + file.additions.length, 0);
  if (edits === 0) {
    throw new Error("The pinned dataset needs a Family file members add to.");
  }
  const totals = {
    folders: folders.length,
    notes: folders.reduce((sum, item) => sum + item.notes.length, 0),
    files: folders.reduce((sum, item) => sum + item.files.length, 0),
    calendars: folders.reduce((sum, item) => sum + item.calendars.length, 0),
    grants: folders.reduce((sum, item) => sum + item.grants.length, 0),
  };
  return {
    album,
    calendar,
    edits,
    expectedText,
    family,
    note,
    records,
    totals,
  };
}

function rootFolder(session: CliSession, nodes: FolderNodes, name: string) {
  const rootId = session.sdk.runtime.input().auth.rootContainerId;
  const folders = nodes.filter(
    (node) => node.parentId === rootId && node.name === name,
  );
  expect(folders).toHaveLength(1);
  return folders[0]?.id ?? "";
}

function syncIdle(sdk: Tearleads) {
  return getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  ).waitForIdle({ timeoutMs: 30_000 });
}

/** Moves a folder's document into another folder, as its owner would. */
async function moveFolderDocument(
  sdk: Tearleads,
  row: Awaited<ReturnType<typeof readFolderNote>>["row"],
  toId: string,
) {
  const moved = await sdk.containerContents
    .documentLinks()
    .moveDocumentToContainer({
      note: row,
      targetContainerId: toId,
      replaceLinkedContainers: true,
      expandNode: () => {},
      mergeDocumentSummary: () => {},
      setLinkedContainerIdsForDocument: () => {},
    });
  expect(moved.note?.containerId).toBe(toId);
  expect(await syncIdle(sdk)).toBe(true);
}

/** The access levels the named group holds on the folder. */
async function groupAccess(sdk: Tearleads, name: string, folderId: string) {
  const state = await sdk.organizations.loadDirectoryAndGroups();
  const group = state?.groups.find((candidate) => candidate.name === name);
  expect(group).toBeDefined();
  const containers = await sdk.organizations.loadGroupContainers(
    group?.groupId ?? "",
  );
  return containers?.containers
    .filter(({ containerId }) => containerId === folderId)
    .map(({ accessLevel }) => accessLevel);
}

/** The folder's one note: its summary, synced text, and distinct writers. */
async function readFolderNoteFromOpened(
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

async function readFolderNote(sdk: Tearleads, folderId: string) {
  return readFolderNoteFromOpened(
    sdk,
    await readFolderDocuments(sdk, folderId),
  );
}

test("seedFolders shares each folder with its groups, seeds notes, calendars, and album photos", async () => {
  const {
    album,
    calendar,
    edits,
    expectedText,
    family,
    note,
    records,
    totals,
  } = await familyFixture();
  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);

  expect(await seedFamily(seedPhrase, true, "2026-12-01")).toEqual({
    ...totals,
    additions: note.additions.length,
    edits,
    moved: 0,
    left: 0,
    signIns: note.additions.length + edits,
  });
  // A rerun on a later day reuses the folders and calendar despite newer
  // relative dates, keeps the grants, and sees every line already in the note
  // and every member's fields and rows already in the files.
  expect(await seedFamily(seedPhrase, true, "2027-01-15")).toEqual({
    ...totals,
    grants: 0,
    additions: 0,
    edits: 0,
    moved: 0,
    left: 0,
    signIns: 0,
  });

  await asOwner(seedPhrase, async (session) => {
    const { sdk, userId } = session;
    const { nodes } = await loadFolderTree(session);
    const folderId = rootFolder(session, nodes, family.name);
    expect(await groupAccess(sdk, family.name, folderId)).toEqual(["write"]);
    const familyDocs = await readFolderDocuments(sdk, folderId);
    const seededCalendar = familyDocs.find(
      ({ snapshot }) => snapshot.documentKind === "calendar",
    );
    const { calendarName } = calendar.fields ?? {};
    expect(seededCalendar?.snapshot.title).toBe(calendarName);
    expect(seededCalendar?.snapshot.rows).toHaveLength(
      calendar.rows?.length ?? 0,
    );
    const { text, writers } = await readFolderNoteFromOpened(sdk, familyDocs);
    expect(text).toBe(expectedText);
    // The owner and each member wrote their own part of the note.
    expect(writers.has(userId)).toBe(true);
    expect(writers.size).toBe(1 + note.additions.length);

    await expectFolderRecords(sdk, userId, familyDocs, records);
    const expectedFamilyPdfs = family.files.filter(
      ({ document }) => document.kind === "pdf",
    );
    expect(expectedFamilyPdfs.length).toBeGreaterThan(0);
    expect(
      familyDocs.filter(({ snapshot }) => snapshot.documentKind === "pdf"),
    ).toHaveLength(expectedFamilyPdfs.length);

    const albumId = rootFolder(session, nodes, album.name);
    expect(await groupAccess(sdk, family.name, albumId)).toEqual(["write"]);
    const albumDocs = await readFolderDocuments(sdk, albumId);
    expect(
      albumDocs.filter(({ snapshot }) => snapshot.documentKind === "image"),
    ).toHaveLength(album.files.length);
  });
}, 300_000);

test("a note the owner moved out of its folder stays unshared, without lines", async () => {
  const { edits, family, note, totals } = await familyFixture();
  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
  // A plain seed writes the note in the folder, with no grant and no lines.
  expect(await seedFamily(seedPhrase, false)).toMatchObject({
    ...totals,
    grants: 0,
    additions: 0,
  });

  const elsewhereId = await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const { nodes } = await loadFolderTree(session);
    const rootId = sdk.runtime.input().auth.rootContainerId;
    if (!rootId) throw new Error("Missing the personal root.");
    const elsewhere = await sdk.containerContents
      .openTree()
      .createChild(rootId, "Elsewhere");
    if (!elsewhere) throw new Error("Could not create the target folder.");
    expect(await syncIdle(sdk)).toBe(true);
    const { row } = await readFolderNote(
      sdk,
      rootFolder(session, nodes, family.name),
    );
    await moveFolderDocument(sdk, row, elsewhere.id);
    return elsewhere.id;
  });

  // The seed shares its own folder but keeps the note where the owner put
  // it, so no member signs in to add a line to the moved note; they still
  // add to the files left in the folder.
  expect(await seedFamily(seedPhrase)).toEqual({
    ...totals,
    additions: 0,
    edits,
    moved: 1,
    left: 0,
    signIns: edits,
  });
  await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    await loadFolderTree(session);
    expect(await groupAccess(sdk, family.name, elsewhereId)).toEqual([]);
    const { text, writers } = await readFolderNote(sdk, elsewhereId);
    expect(text).toBe(note.document.text ?? "");
    expect(writers).toEqual(new Set([session.userId]));
  });
}, 300_000);

test("a folder of the user's own by the dataset's name is left alone", async () => {
  const { edits, expectedText, family, note, totals } = await familyFixture();
  const { spec, datasetSha256, readAttachment } = await loadContinuityAssets();
  const other = continuityDocuments(spec).find(
    (document) => document.kind === "note",
  );
  if (!other) throw new Error("The pinned dataset has no root note.");
  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
  // The user's own folder by that name, holding a note of theirs.
  const mineId = await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const account = await resolveSeedAccount(session, undefined);
    const mine = await sdk.containerContents
      .openTree()
      .createChild(account.rootId, family.name);
    if (!mine) throw new Error("Could not create the user's folder.");
    expect(await syncIdle(sdk)).toBe(true);
    const run = createSeedRun(session, {
      rootId: account.rootId,
      signingPrivateKey: account.signingPrivateKey,
      datasetSha256,
      readAttachment,
      folders: new Set([mine.id]),
    });
    expect(await seedContinuityDocument(run, other, mine.id)).not.toBe(
      "purged",
    );
    return mine.id;
  });

  // The seed makes its own folder, numbered past the user's, and a rerun
  // finds it again through its note.
  expect(await seedFamily(seedPhrase)).toEqual({
    ...totals,
    additions: note.additions.length,
    edits,
    moved: 0,
    left: 0,
    signIns: note.additions.length + edits,
  });
  expect(await seedFamily(seedPhrase)).toEqual({
    ...totals,
    grants: 0,
    additions: 0,
    edits: 0,
    moved: 0,
    left: 0,
    signIns: 0,
  });
  await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const { nodes } = await loadFolderTree(session);
    expect(rootFolder(session, nodes, family.name)).toBe(mineId);
    expect(await groupAccess(sdk, family.name, mineId)).toEqual([]);
    const seededId = rootFolder(session, nodes, `${family.name} (2)`);
    expect(await groupAccess(sdk, family.name, seededId)).toEqual(["write"]);
    const { row, text } = await readFolderNote(sdk, seededId);
    expect(text).toBe(expectedText);
    // The owner moves the seeded note into their own folder of that name.
    await moveFolderDocument(sdk, row, mineId);
  });
  // The seed knows its folder by id, not by name or by where its note is, so
  // the user's folder stays unshared.
  expect(await seedFamily(seedPhrase)).toMatchObject({
    folders: totals.folders,
    grants: 0,
    additions: 0,
    signIns: 0,
  });
  await asOwner(seedPhrase, async (session) => {
    await loadFolderTree(session);
    expect(await groupAccess(session.sdk, family.name, mineId)).toEqual([]);
  });
}, 300_000);

test("a seed folder the owner moved out of the root is left whole", async () => {
  const { album, expectedText, family, totals } = await familyFixture();
  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
  await seedFamily(seedPhrase);
  const familyId = await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const { nodes } = await loadFolderTree(session);
    const rootId = sdk.runtime.input().auth.rootContainerId;
    if (!rootId) throw new Error("Missing the personal root.");
    const id = rootFolder(session, nodes, family.name);
    const tree = sdk.containerContents.openTree();
    const archive = await tree.createChild(rootId, "Archive");
    if (!archive) throw new Error("Could not create the target folder.");
    expect(await syncIdle(sdk)).toBe(true);
    expect((await tree.moveContainer(id, archive.id))?.parentId).toBe(
      archive.id,
    );
    expect(await syncIdle(sdk)).toBe(true);
    return id;
  });
  // A folder in Trash is out of the root the same way.
  expect(await seedFamily(seedPhrase)).toEqual({
    folders: totals.folders - 1,
    notes: 0,
    files: album.files.length,
    calendars: 0,
    grants: 0,
    additions: 0,
    edits: 0,
    moved: 0,
    left: 1,
    signIns: 0,
  });
  await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const { nodes } = await loadFolderTree(session);
    const rootId = sdk.runtime.input().auth.rootContainerId;
    expect(
      nodes.some(
        (node) => node.parentId === rootId && node.name === family.name,
      ),
    ).toBe(false);
    expect(await groupAccess(sdk, family.name, familyId)).toEqual(["write"]);
    expect((await readFolderNote(sdk, familyId)).text).toBe(expectedText);
  });
}, 300_000);

test("a seed folder emptied from Trash stops the folder step", async () => {
  const { family } = await familyFixture();
  const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
  await seedFamily(seedPhrase, false);
  await asOwner(seedPhrase, async (session) => {
    const { sdk } = session;
    const { nodes } = await loadFolderTree(session);
    const rootId = sdk.runtime.input().auth.rootContainerId;
    if (!rootId) throw new Error("Missing the personal root.");
    const familyId = rootFolder(session, nodes, family.name);
    for (const { row } of await readFolderDocuments(sdk, familyId)) {
      await moveFolderDocument(sdk, row, rootId);
    }
    // Emptying a folder from Trash deletes it on the server, which keeps its id.
    expect(
      await sdk.containerContents.openTree().deleteContainer(familyId),
    ).toBe(true);
    expect(await syncIdle(sdk)).toBe(true);
  });
  await expect(seedFamily(seedPhrase, false)).rejects.toThrow(
    `If you emptied the seed's ${family.name} folder from Trash`,
  );
}, 300_000);
