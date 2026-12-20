import { afterEach, beforeEach, expect, test } from "bun:test";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import {
  createNoteVault,
  engineWithDispatch,
  type NoteVault,
} from "../../../test/helpers/noteVault";

const BYTES = new TextEncoder().encode("one file in two notes");
const STORAGE_KEY = localAttachmentStorageKey(sha256Hex(BYTES));
const UPLOAD = { bytes: BYTES, mimeType: "text/plain", name: "one.txt" };

let vault: NoteVault;

beforeEach(async () => {
  vault = await createNoteVault();
});

afterEach(() => vault.close());

async function readFile(): Promise<Uint8Array | null> {
  const read = await vault.client.dispatch({
    method: "readBlob",
    storageKey: STORAGE_KEY,
  });
  return read.kind === "blobRead" ? read.bytes : null;
}

test("a file is attached although the last other note that named it goes in between", async () => {
  const first = await vault.openNote(vault.client, "note-first");
  await first.attachFiles([UPLOAD]);

  let goneInBetween = false;
  const racing = engineWithDispatch(vault.client, async (command, send) => {
    const result = await send(command);
    if (command.method === "writeBlob" && !goneInBetween) {
      await send({
        force: true,
        localId: "note-first",
        method: "deleteDocument",
        purgeBlobs: true,
      });
      goneInBetween = (await readFile()) === null;
    }
    return result;
  });
  const second = await vault.openNote(racing, "note-second");
  await second.attachFiles([UPLOAD]);

  expect(goneInBetween).toBe(true);
  expect(second.getSnapshot().attachments.map(({ name }) => name)).toEqual([
    "one.txt",
  ]);
  expect(await readFile()).toEqual(BYTES);
});

test("an attach that fails twice reports its error and names no file", async () => {
  let stored = 0;
  const losing = engineWithDispatch(vault.client, async (command, send) => {
    if (command.method === "writeBlob") stored += 1;
    if (command.method === "applyDocumentSessionEdit") {
      await send({ method: "deleteBlob", storageKey: STORAGE_KEY });
    }
    return send(command);
  });
  const note = await vault.openNote(losing, "note-losing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("writeBlob");

  // At first, and once more after the file was lost.
  expect(stored).toBe(2);
  expect(note.getSnapshot().attachments).toEqual([]);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual({});
});

test("an attach that the document does not take reports it", async () => {
  let searches = 0;
  const refusing = engineWithDispatch(vault.client, (command, send) => {
    if (command.method === "readBlob") searches += 1;
    return send(
      command.method === "applyDocumentSessionEdit"
        ? { method: "listContainers" }
        : command,
    );
  });
  const note = await vault.openNote(refusing, "note-refusing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("did not take");

  expect(note.getSnapshot().attachments).toEqual([]);
  expect(searches).toBe(0);
});

test("an attach to a note that can only be read reports it and stores no file", async () => {
  await vault.client.dispatch({
    method: "saveDocument",
    params: {
      containerId: vault.folderId,
      documentKind: "note",
      effectiveAccessLevel: "read",
      localId: "note-read-only",
      organizationId: "org-note-vault",
      text: "Locked",
    },
  });
  const note = await vault.openNote(vault.client, "note-read-only");
  expect(note.getSnapshot().canWrite).toBe(false);

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("did not take");
  await expect(note.replaceAttachment("slot", UPLOAD)).rejects.toThrow(
    "did not take",
  );
  // Nothing to attach is no failure.
  await note.attachFiles([]);
  expect(await readFile()).toBeNull();
});

test("a failed attach reports its own error, not that of the search for lost files", async () => {
  const failing = engineWithDispatch(vault.client, (command, send) => {
    if (command.method === "applyDocumentSessionEdit") {
      return Promise.reject(new Error("the edit failed"));
    }
    if (command.method === "readBlob") {
      return Promise.reject(new Error("the search failed"));
    }
    return send(command);
  });
  const note = await vault.openNote(failing, "note-failing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("the edit failed");
});

test("a replacement that fails twice leaves the slot with its file, across restarts", async () => {
  const written = await vault.openNote(vault.client, "note-replacing");
  await written.attachFiles([UPLOAD]);
  const { attachments } = written.getSnapshot();
  const slotId = attachments[0]?.slotId ?? "";
  await vault.restart();

  const bytes = new TextEncoder().encode("a newer file");
  const storageKey = localAttachmentStorageKey(sha256Hex(bytes));
  const losing = engineWithDispatch(vault.client, async (command, send) => {
    if (command.method === "applyDocumentSessionEdit") {
      await send({ method: "deleteBlob", storageKey });
    }
    return send(command);
  });
  const note = await vault.openNote(losing, "note-replacing");

  await expect(
    note.replaceAttachment(slotId, { ...UPLOAD, bytes }),
  ).rejects.toThrow("writeBlob");

  expect(note.getSnapshot().attachments).toEqual(attachments);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual({
    [slotId]: STORAGE_KEY,
  });

  await vault.restart();
  const reopened = await vault.openNote(vault.client, "note-replacing");
  expect(reopened.getSnapshot().attachments).toEqual(attachments);
  expect(reopened.getSnapshot().attachmentStorageKeyBySlotId).toEqual({
    [slotId]: STORAGE_KEY,
  });
  expect(await readFile()).toEqual(BYTES);
});

test("a lost file is asked for while online, and only once", async () => {
  const written = await vault.openNote(vault.client, "note-lost-file");
  await written.attachFiles([UPLOAD]);
  await vault.restart();

  const requests: string[] = [];
  const watched = engineWithDispatch(vault.client, (command, send) => {
    requests.push(command.method);
    return send(command);
  });
  const note = await vault.openNote(watched, "note-lost-file", "remote-note");
  const asks = async (online: boolean) => {
    vault.tearleads.network.setOnline(online);
    note.updateRuntime(
      vault.tearleads.documents.workflowRuntime(vault.folderId),
    );
    requests.length = 0;
    await note.checkHeldAttachments();
    return requests.filter((method) => method === "syncRequestAttachmentSync")
      .length;
  };

  expect(await asks(true)).toBe(0);
  await vault.client.dispatch({
    method: "deleteBlob",
    storageKey: STORAGE_KEY,
  });
  expect(await asks(false)).toBe(0);
  expect(await asks(true)).toBe(1);
  expect(await asks(true)).toBe(0);
});
