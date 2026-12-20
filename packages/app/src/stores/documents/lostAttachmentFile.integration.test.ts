import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import {
  createNoteVault,
  engineWith,
  engineWithDispatch,
  type NoteVault,
} from "../../../test/helpers/noteVault";

const LOCAL_ID = "note-lost-file";
const DOCUMENT_ID = "remote-lost-file";
const BYTES = new TextEncoder().encode("a file this device has lost");
const STORAGE_KEY = localAttachmentStorageKey(sha256Hex(BYTES));
const UPLOAD = { bytes: BYTES, mimeType: "text/plain", name: "lost.txt" };

type SyncStatusListener = Parameters<EngineClient["onSyncStatus"]>[0];

let vault: NoteVault;

beforeEach(async () => {
  vault = await createNoteVault();
  const note = await openNote(vault.client);
  await note.attachFiles([UPLOAD]);
  expect(note.getSnapshot().attachments).toHaveLength(1);
  await vault.restart();
});

afterEach(() => vault.close());

const openNote = (engine: EngineClient) => vault.openNote(engine, LOCAL_ID);

type Note = Awaited<ReturnType<typeof openNote>>;

/** The state and the storage key of the note's only file. */
function shownFile(note: Note) {
  const snapshot = note.getSnapshot();
  expect(snapshot.attachments).toHaveLength(1);
  const slotId = snapshot.attachments[0]?.slotId ?? "";
  return {
    slotId,
    status: snapshot.attachmentStatusBySlotId[slotId],
    storageKey: snapshot.attachmentStorageKeyBySlotId[slotId],
  };
}

async function loseFile(): Promise<void> {
  await vault.client.dispatch({
    method: "deleteBlob",
    storageKey: STORAGE_KEY,
  });
}

async function bringFileBack(): Promise<void> {
  await vault.client.dispatch({
    bytes: BYTES,
    method: "writeBlob",
    storageKey: STORAGE_KEY,
  });
}

/** The same engine, whose answers record another local file for the note. */
function engineRecording(
  recorded: () => { readonly storageKey?: string },
): EngineClient {
  return engineWithDispatch(vault.client, async (command, send) => {
    const answer = await send(command);
    if (answer.kind !== "documentSessionSnapshot") return answer;
    const attachments = answer.snapshot.attachments.map(
      ({ storageKey, ...attachment }) => ({
        ...attachment,
        ...(storageKey === STORAGE_KEY ? recorded() : { storageKey }),
      }),
    );
    return { ...answer, snapshot: { ...answer.snapshot, attachments } };
  });
}

/** Opens the note after its file was lost, and finds that out. */
async function openWithLostFile(engine: EngineClient): Promise<Note> {
  await loseFile();
  const note = await openNote(engine);
  await note.checkHeldAttachments();
  expect(shownFile(note)).toMatchObject({
    status: "unavailable",
    storageKey: undefined,
  });
  return note;
}

test("a held file is not marked", async () => {
  const note = await openNote(vault.client);
  await note.checkHeldAttachments();
  expect(shownFile(note)).toMatchObject({
    status: undefined,
    storageKey: STORAGE_KEY,
  });
});

test("a lost file is marked as unavailable until it is back", async () => {
  const note = await openWithLostFile(vault.client);

  // The answer to an edit names the lost file again.
  await note.setText("The file is still lost");
  expect(shownFile(note)).toMatchObject({
    status: "unavailable",
    storageKey: undefined,
  });

  await bringFileBack();
  await note.checkHeldAttachments();
  expect(shownFile(note)).toMatchObject({
    status: undefined,
    storageKey: STORAGE_KEY,
  });
});

test("the end of a sync looks again for a lost file", async () => {
  const listeners = new Set<SyncStatusListener>();
  const reads: string[] = [];
  const reading = engineWithDispatch(vault.client, (command, send) => {
    if (command.method === "readBlob") reads.push(command.storageKey);
    return send(command);
  });
  const engine = engineWith(reading, {
    onSyncStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const note = await openWithLostFile(engine);
  let notify = () => {};
  const unsubscribe = note.subscribe(() => notify());
  const answer = await vault.client.dispatch({ method: "syncStatus" });
  if (answer.kind !== "syncStatus") throw new Error("no sync status");
  const report = (syncing: boolean) => {
    const pendingAttachmentSyncs = syncing
      ? [{ documentId: DOCUMENT_ID, localId: LOCAL_ID }]
      : [];
    for (const listener of listeners) {
      listener({ ...answer.status, pendingAttachmentSyncs });
    }
  };

  // This sync did not bring the file.
  reads.length = 0;
  report(true);
  expect(reads).toEqual([]);
  report(false);
  expect(reads).toEqual([STORAGE_KEY]);
  await vault.client.dispatch({ method: "syncStatus" });
  expect(shownFile(note).status).toBe("unavailable");

  const back = new Promise<void>((resolve) => {
    notify = () => {
      if (shownFile(note).status === undefined) resolve();
    };
  });
  report(true);
  await bringFileBack();
  report(false);
  await back;
  expect(shownFile(note).storageKey).toBe(STORAGE_KEY);

  // A held file is not read again.
  reads.length = 0;
  report(true);
  report(false);
  expect(reads).toEqual([]);
  unsubscribe();
});

test("the same file attached again is not marked", async () => {
  const note = await openWithLostFile(vault.client);
  const { slotId } = shownFile(note);

  await note.replaceAttachment(slotId, UPLOAD);
  expect(shownFile(note)).toEqual({
    slotId,
    status: undefined,
    storageKey: STORAGE_KEY,
  });
});

test("a failed read does not mark a file", async () => {
  const failing = engineWithDispatch(vault.client, (command, send) =>
    command.method === "readBlob"
      ? Promise.reject(new Error("the read failed"))
      : send(command),
  );
  const note = await openNote(failing);
  await note.checkHeldAttachments();
  expect(shownFile(note)).toMatchObject({
    status: undefined,
    storageKey: STORAGE_KEY,
  });
});

test("another file that the engine records is not marked", async () => {
  let recorded = { storageKey: STORAGE_KEY };
  const note = await openWithLostFile(engineRecording(() => recorded));

  // A download may store the file under another key.
  recorded = { storageKey: "blob-downloaded" };
  await note.setText("The file was downloaded");
  expect(shownFile(note)).toMatchObject({
    status: undefined,
    storageKey: "blob-downloaded",
  });
});

test("a file that is replaced during the check is not marked", async () => {
  await loseFile();
  const bytes = new TextEncoder().encode("a newer file");
  let replace: (() => Promise<void>) | undefined;
  const racing = engineWithDispatch(vault.client, async (command, send) => {
    const answer = await send(command);
    if (command.method === "readBlob" && replace) {
      const run = replace;
      replace = undefined;
      await run();
    }
    return answer;
  });
  const note = await openNote(racing);
  const { slotId } = shownFile(note);
  replace = async () => {
    await note.replaceAttachment(slotId, { ...UPLOAD, bytes });
  };

  await note.checkHeldAttachments();
  expect(replace).toBeUndefined();
  expect(shownFile(note)).toEqual({
    slotId,
    status: undefined,
    storageKey: localAttachmentStorageKey(sha256Hex(bytes)),
  });
});

test("a file that was never downloaded is not marked", async () => {
  await loseFile();
  // On a new device the engine records no file until the first download is done.
  const note = await openNote(engineRecording(() => ({})));
  await note.checkHeldAttachments();
  expect(shownFile(note)).toMatchObject({
    status: undefined,
    storageKey: undefined,
  });
});
