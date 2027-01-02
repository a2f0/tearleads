import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import {
  createEngineDocumentLinks,
  localAttachmentStorageKey,
} from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import { engineWithDispatch } from "../../../test/helpers/engine/engineWith";
import {
  createNoteVault,
  type NoteVault,
} from "../../../test/helpers/noteVault";

const LOCAL_ID = "note-copy-states";
const BYTES = new TextEncoder().encode("a file with a state");
const STORAGE_KEY = localAttachmentStorageKey(sha256Hex(BYTES));
const UPLOAD = { bytes: BYTES, mimeType: "text/plain", name: "state.txt" };

let vault: NoteVault;

beforeEach(async () => {
  vault = await createNoteVault();
});

afterEach(() => vault.close());

const openNote = (engine: EngineClient) => vault.openNote(engine, LOCAL_ID);

type Note = Awaited<ReturnType<typeof openNote>>;

function shownFile(note: Note) {
  const shown = note.getSnapshot();
  const slotId = shown.attachments[0]?.slotId ?? "";
  return [
    shown.attachmentStatusBySlotId[slotId],
    shown.attachmentStorageKeyBySlotId[slotId],
  ];
}

function setSignedIn(isAuthenticated: boolean): void {
  vault.tearleads.session.setContext({
    authToken: isAuthenticated ? "token" : null,
    containerId: vault.folderId,
    defaultOrganizationId: "organization",
    isAuthenticated,
    isRoot: false,
    organizationId: "organization",
    userId: isAuthenticated ? "alice" : null,
  });
}

const signIn = () => setSignedIn(true);

/** The same engine after a sync that has changed what it says about the file. */
function engineSaying(copy: "differs" | undefined): EngineClient {
  return engineWithDispatch(vault.client, async (command, send) => {
    const answer = await send(command);
    if (answer.kind !== "documentSessionSnapshot") return answer;
    const attachments = answer.snapshot.attachments.map(
      ({ copy: _said, ...file }) => (copy ? { ...file, copy } : file),
    );
    return { ...answer, snapshot: { ...answer.snapshot, attachments } };
  });
}

test("a file that waits for its upload is shown as syncing", async () => {
  signIn();
  const note = await openNote(vault.client);
  await note.attachFiles([UPLOAD]);
  expect(shownFile(note)).toEqual(["syncing", STORAGE_KEY]);

  await vault.restart();
  const reopened = await openNote(vault.client);
  expect(shownFile(reopened)).toEqual(["syncing", STORAGE_KEY]);
});

function syncRuntime(note: Note): void {
  const runtime = createEngineDocumentLinks(vault.client, vault.tearleads, {
    dbStatus: "ready",
    execSql: async () => [],
  }).documentRuntime(vault.folderId);
  note.updateRuntime(runtime);
}

test("without a sign-in nothing is syncing, and signing in or out updates open notes", async () => {
  const note = await openNote(vault.client);
  await note.attachFiles([UPLOAD]);
  expect(shownFile(note)).toEqual([undefined, STORAGE_KEY]);

  let notifications = 0;
  const unsubscribe = note.subscribe(() => {
    notifications += 1;
  });

  signIn();
  syncRuntime(note);
  expect(notifications).toBe(1);
  expect(shownFile(note)).toEqual(["syncing", STORAGE_KEY]);

  setSignedIn(false);
  syncRuntime(note);
  expect(notifications).toBe(2);
  expect(shownFile(note)).toEqual([undefined, STORAGE_KEY]);
  unsubscribe();
});

for (const [copy, status] of [
  [undefined, undefined],
  ["differs", "intent-mismatch"],
] as const) {
  test(`a file of which the engine says ${copy ?? "nothing"} is shown so`, async () => {
    signIn();
    const note = await openNote(vault.client);
    await note.attachFiles([UPLOAD]);
    await vault.restart();
    const reopened = await openNote(engineSaying(copy));
    expect(shownFile(reopened)).toEqual([status, STORAGE_KEY]);
  });
}

test("a waiting file that is lost is shown as lost, until it returns or is attached again", async () => {
  signIn();
  const note = await openNote(vault.client);
  await note.attachFiles([UPLOAD]);
  const lose = async () => {
    await vault.client.dispatch({
      method: "deleteBlob",
      storageKey: STORAGE_KEY,
    });
    await note.checkHeldAttachments();
    expect(shownFile(note)).toEqual(["unavailable", undefined]);
  };

  await lose();
  await note.setText("An edit does not bring it back");
  expect(shownFile(note)).toEqual(["unavailable", undefined]);

  await vault.client.dispatch({
    bytes: BYTES,
    method: "writeBlob",
    storageKey: STORAGE_KEY,
  });
  await note.checkHeldAttachments();
  expect(shownFile(note)).toEqual(["syncing", STORAGE_KEY]);

  await lose();
  const slotId = note.getSnapshot().attachments[0]?.slotId ?? "";
  await note.replaceAttachment(slotId, UPLOAD);
  expect(shownFile(note)).toEqual(["syncing", STORAGE_KEY]);
});
