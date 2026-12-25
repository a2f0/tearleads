import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import { makeBaseSyncStatus } from "../../../test/helpers/engineIntegrationHarness";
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
type Wrap = Parameters<typeof engineWithDispatch>[1];

let vault: NoteVault;

beforeEach(async () => {
  vault = await createNoteVault();
  const note = await openNote(vault.client);
  await note.attachFiles([UPLOAD]);
  expect(note.getSnapshot().attachments).toHaveLength(1);
  await vault.restart();
});

afterEach(() => vault.close());

const openNote = (engine: EngineClient, documentId?: string) =>
  vault.openNote(engine, LOCAL_ID, documentId);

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
  recorded: () => { readonly storageKey: string },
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

/** The same engine with a sync that reports what the test says. */
function engineWithSync(wrap: Wrap) {
  const listeners = new Set<SyncStatusListener>();
  let status = makeBaseSyncStatus();
  const answering = engineWithDispatch(vault.client, async (command, send) =>
    command.method === "syncStatus"
      ? { kind: "syncStatus", status }
      : wrap(command, send),
  );
  return {
    engine: engineWith(answering, {
      onSyncStatus(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
    report(next: Parameters<typeof makeBaseSyncStatus>[0]) {
      status = makeBaseSyncStatus(next);
      for (const listener of listeners) listener(status);
    },
  };
}

/** An engine that counts the requests for lost files. */
function engineWithRequests(
  takesRequest: () => boolean | Promise<void> = () => true,
) {
  let count = 0;
  const sync = engineWithSync(async (command, send) => {
    if (command.method !== "syncRequestAttachmentSync") return send(command);
    count += 1;
    if ((await takesRequest()) === false) {
      throw new Error("the request was not taken");
    }
    return { kind: "syncStatus", status: makeBaseSyncStatus() };
  });
  return { ...sync, requests: () => count };
}

function signIn(userId: string): void {
  vault.tearleads.session.setContext({
    authToken: "token",
    containerId: vault.folderId,
    defaultOrganizationId: "organization",
    isAuthenticated: true,
    isRoot: false,
    organizationId: "organization",
    userId,
  });
}

/** Opens the note for the current user and connection, as its page does. */
async function checkFiles(engine: EngineClient): Promise<void> {
  const note = await openNote(engine, DOCUMENT_ID);
  await note.checkHeldAttachments();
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
  const checks: string[] = [];
  const { engine, report } = engineWithSync((command, send) => {
    if (command.method === "checkDocumentFiles") {
      checks.push(...command.files.map(({ contentSha256 }) => contentSha256));
    }
    return send(command);
  });
  const note = await openWithLostFile(engine);
  let notify = () => {};
  const unsubscribe = note.subscribe(() => notify());
  const start = () =>
    report({
      pendingAttachmentSyncs: [{ documentId: DOCUMENT_ID, localId: LOCAL_ID }],
    });

  // This sync did not bring the file.
  checks.length = 0;
  start();
  expect(checks).toEqual([]);
  report({});
  expect(checks).toEqual([sha256Hex(BYTES)]);
  await vault.client.dispatch({
    method: "readBlob",
    storageKey: STORAGE_KEY,
  });
  expect(shownFile(note).status).toBe("unavailable");

  const back = new Promise<void>((resolve) => {
    notify = () => {
      if (shownFile(note).status === undefined) resolve();
    };
  });
  start();
  await bringFileBack();
  report({});
  await back;
  expect(shownFile(note).storageKey).toBe(STORAGE_KEY);

  // Nobody looks for a held file again.
  checks.length = 0;
  start();
  report({});
  expect(checks).toEqual([]);
  unsubscribe();
});

test("a lost file is asked for while online, and only once", async () => {
  signIn("alice");
  const { engine, requests } = engineWithRequests();
  await checkFiles(engine);
  expect(requests()).toBe(0);

  await loseFile();
  vault.tearleads.network.setOnline(false);
  await checkFiles(engine);
  expect(requests()).toBe(0);

  vault.tearleads.network.setOnline(true);
  await checkFiles(engine);
  await checkFiles(engine);
  expect(requests()).toBe(1);
});

test("a lost file found before sync runs for the user is asked for then", async () => {
  signIn("alice");
  const { engine, report, requests } = engineWithRequests();
  report({ authenticated: false });
  await loseFile();
  const note = await openNote(engine, DOCUMENT_ID);
  const unsubscribe = note.subscribe(() => {});
  await note.checkHeldAttachments();
  expect(shownFile(note).status).toBe("unavailable");
  report({ authenticated: false });
  expect(requests()).toBe(0);

  report({});
  report({});
  expect(requests()).toBe(1);
  unsubscribe();
});

test("a request that the engine does not take is made again", async () => {
  signIn("alice");
  let takesRequest = false;
  const { engine, requests } = engineWithRequests(() => takesRequest);
  await loseFile();
  await checkFiles(engine);
  expect(requests()).toBe(1);

  takesRequest = true;
  await checkFiles(engine);
  await checkFiles(engine);
  expect(requests()).toBe(2);
});

for (const next of ["alice", "bob"]) {
  test(`a request made under alice's sign-in does not count after ${next} signs in`, async () => {
    const { engine, requests } = engineWithRequests();
    signIn("alice");
    await loseFile();
    await checkFiles(engine);
    expect(requests()).toBe(1);

    // A sign-out alone is no reason to ask again, also while the engine still
    // reports a sync that is ready.
    vault.tearleads.session.logout();
    await checkFiles(engine);
    expect(requests()).toBe(1);

    signIn(next);
    await checkFiles(engine);
    await checkFiles(engine);
    expect(requests()).toBe(2);
  });
}

test("a request that a sign-out cuts off does not count after the next sign-in", async () => {
  const cutOff = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const { engine, requests } = engineWithRequests(() => {
    asked.resolve();
    return cutOff.promise;
  });
  signIn("alice");
  await loseFile();
  const check = checkFiles(engine);
  await asked.promise;
  vault.tearleads.session.logout();
  signIn("alice");
  cutOff.resolve();
  await check;

  await checkFiles(engine);
  await checkFiles(engine);
  expect(requests()).toBe(2);
});

test("a sync that was ready before another sign-in is no reason to ask", async () => {
  const { engine, requests } = engineWithRequests();
  const answer = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  // The note asks for the status when it is shown, and again in its check.
  let statuses = 0;
  const late = engineWithDispatch(engine, async (command, send) => {
    const status = await send(command);
    if (command.method !== "syncStatus") return status;
    statuses += 1;
    if (statuses === 2) reached.resolve();
    await answer.promise;
    return status;
  });
  signIn("alice");
  await loseFile();
  const note = await openNote(late, DOCUMENT_ID);
  const unsubscribe = note.subscribe(() => {});
  const check = note.checkHeldAttachments();
  await reached.promise;
  expect(shownFile(note).status).toBe("unavailable");
  vault.tearleads.session.logout();
  signIn("alice");
  // The note learns of the sign-in when the page opens it again.
  await openNote(late, DOCUMENT_ID);
  answer.resolve();
  await check;
  expect(requests()).toBe(0);
  unsubscribe();
});

test("a note from an earlier sign-in does not make requests repeat", async () => {
  const otherNote = await vault.openNote(vault.client, "note-other-file");
  await otherNote.attachFiles([UPLOAD]);
  signIn("alice");
  const { engine, report, requests } = engineWithRequests();
  await loseFile();
  const open = async (localId: string) => {
    const note = await vault.openNote(engine, localId, `remote-${localId}`);
    const unsubscribe = note.subscribe(() => {});
    await note.checkHeldAttachments();
    return unsubscribe;
  };
  const closeFirst = await open(LOCAL_ID);
  expect(requests()).toBe(1);

  vault.tearleads.session.logout();
  signIn("alice");
  const closeSecond = await open("note-other-file");
  for (let i = 0; i < 3; i += 1) report({});
  expect(requests()).toBe(2);
  closeFirst();
  closeSecond();
});

test("a renewed token is no reason to ask again", async () => {
  const { engine, requests } = engineWithRequests();
  signIn("alice");
  await loseFile();
  await checkFiles(engine);
  vault.tearleads.session.setAuthToken("renewed-token");
  await checkFiles(engine);
  expect(requests()).toBe(1);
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

test("a check that fails does not mark a file", async () => {
  await loseFile();
  const failing = engineWithDispatch(vault.client, (command, send) =>
    command.method === "checkDocumentFiles"
      ? Promise.reject(new Error("the check failed"))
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

const NEWER_BYTES = new TextEncoder().encode("a newer file");

for (const { bytes, isLost, title } of [
  { bytes: NEWER_BYTES, isLost: true, title: "a lost file that is replaced" },
  { bytes: NEWER_BYTES, isLost: false, title: "a held file that is replaced" },
  { bytes: BYTES, isLost: true, title: "a lost file that is attached again" },
]) {
  test(`${title} during the check is shown`, async () => {
    if (isLost) await loseFile();
    let replace: (() => Promise<void>) | undefined;
    const racing = engineWithDispatch(vault.client, async (command, send) => {
      const answer = await send(command);
      if (command.method === "checkDocumentFiles" && replace) {
        const run = replace;
        replace = undefined;
        await run();
      }
      return answer;
    });
    const note = await openNote(racing);
    const { slotId } = shownFile(note);
    replace = () => note.replaceAttachment(slotId, { ...UPLOAD, bytes });

    await note.checkHeldAttachments();
    expect(replace).toBeUndefined();
    expect(shownFile(note)).toEqual({
      slotId,
      status: undefined,
      storageKey: localAttachmentStorageKey(sha256Hex(bytes)),
    });
  });
}

for (const state of ["not-yet-here", "unreadable"] as const) {
  test(`a file that is ${state} is not marked`, async () => {
    const answering = engineWithDispatch(vault.client, async (command, send) =>
      command.method === "checkDocumentFiles"
        ? {
            files: command.files.map(({ slotId }) => ({ slotId, state })),
            kind: "documentFilesChecked",
          }
        : send(command),
    );
    const note = await openNote(answering);
    await note.checkHeldAttachments();
    expect(shownFile(note)).toMatchObject({
      status: undefined,
      storageKey: STORAGE_KEY,
    });
  });
}
