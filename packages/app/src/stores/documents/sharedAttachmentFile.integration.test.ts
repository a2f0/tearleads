import { afterEach, beforeEach, expect, test } from "bun:test";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import { engineWithDispatch } from "../../../test/helpers/engine/engineWith";
import {
  createNoteVault,
  type NoteVault,
} from "../../../test/helpers/noteVault";

const BYTES = new TextEncoder().encode("one file in two notes");
const STORAGE_KEY = localAttachmentStorageKey(sha256Hex(BYTES));
const UPLOAD = { bytes: BYTES, mimeType: "text/plain", name: "one.txt" };

type Send = Parameters<Parameters<typeof engineWithDispatch>[1]>[1];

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

/** The same engine, which runs `before` when an edit arrives. */
const engineBeforeEdits = (before: (send: Send) => Promise<unknown>) =>
  engineWithDispatch(vault.client, async (command, send) => {
    if (command.method === "applyDocumentSessionEdit") await before(send);
    return send(command);
  });

test("a file is attached although the last other note that named it just went", async () => {
  const first = await vault.openNote(vault.client, "note-first");
  await first.attachFiles([UPLOAD]);

  let isGone = false;
  const racing = engineBeforeEdits(async (send) => {
    await send({
      force: true,
      localId: "note-first",
      method: "deleteDocument",
      purgeBlobs: true,
    });
    isGone = (await readFile()) === null;
  });
  const second = await vault.openNote(racing, "note-second");
  await second.attachFiles([UPLOAD]);

  expect(isGone).toBe(true);
  expect(second.getSnapshot().attachments.map(({ name }) => name)).toEqual([
    "one.txt",
  ]);
  expect(await readFile()).toEqual(BYTES);
});

test("an attach that fails reports its error and names no file", async () => {
  const failing = engineBeforeEdits(() =>
    Promise.reject(new Error("the edit failed")),
  );
  const note = await vault.openNote(failing, "note-failing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("the edit failed");

  expect(note.getSnapshot().attachments).toEqual([]);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual({});
  expect(await readFile()).toBeNull();
});

test("an attach that the document does not take reports it", async () => {
  const refusing = engineWithDispatch(vault.client, (command, send) =>
    send(
      command.method === "applyDocumentSessionEdit"
        ? { method: "listContainers" }
        : command,
    ),
  );
  const note = await vault.openNote(refusing, "note-refusing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("did not take");

  expect(note.getSnapshot().attachments).toEqual([]);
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

test("a replacement that fails leaves the slot with its file, across restarts", async () => {
  const written = await vault.openNote(vault.client, "note-replacing");
  await written.attachFiles([UPLOAD]);
  const { attachments } = written.getSnapshot();
  const slotId = attachments[0]?.slotId ?? "";
  await vault.restart();

  const failing = engineBeforeEdits(() =>
    Promise.reject(new Error("the edit failed")),
  );
  const note = await vault.openNote(failing, "note-replacing");
  const bytes = new TextEncoder().encode("a newer file");
  await expect(
    note.replaceAttachment(slotId, { ...UPLOAD, bytes }),
  ).rejects.toThrow("the edit failed");
  const held = { [slotId]: STORAGE_KEY };
  expect(note.getSnapshot().attachments).toEqual(attachments);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual(held);

  await vault.restart();
  const reopened = await vault.openNote(vault.client, "note-replacing");
  expect(reopened.getSnapshot().attachments).toEqual(attachments);
  expect(reopened.getSnapshot().attachmentStorageKeyBySlotId).toEqual(held);
  expect(await readFile()).toEqual(BYTES);
});
