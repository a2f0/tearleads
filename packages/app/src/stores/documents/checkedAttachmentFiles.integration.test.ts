import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import { engineWithDispatch } from "../../../test/helpers/engine/engineWith";
import {
  createNoteVault,
  engineWithSync,
  type NoteVault,
} from "../../../test/helpers/noteVault";

const LOCAL_ID = "note-two-files";

function upload(name: string) {
  const bytes = new TextEncoder().encode(`the bytes of ${name}`);
  return { bytes, mimeType: "text/plain", name };
}

const FIRST = upload("first.txt");
const SECOND = upload("second.txt");
const keyOf = ({ bytes }: typeof FIRST) =>
  localAttachmentStorageKey(sha256Hex(bytes));

let vault: NoteVault;

beforeEach(async () => {
  vault = await createNoteVault();
  const note = await openNote(vault.client);
  await note.attachFiles([FIRST, SECOND]);
  await vault.restart();
});

afterEach(() => vault.close());

const openNote = (engine: EngineClient) => vault.openNote(engine, LOCAL_ID);

type Note = Awaited<ReturnType<typeof openNote>>;

/** The status and the storage key of each file, by its name. */
function shownFiles(note: Note) {
  const shown = note.getSnapshot();
  return Object.fromEntries(
    shown.attachments.map(({ name, slotId }) => [
      name,
      [
        shown.attachmentStatusBySlotId[slotId],
        shown.attachmentStorageKeyBySlotId[slotId],
      ],
    ]),
  );
}

function slotOf(note: Note, name: string): string {
  const { attachments } = note.getSnapshot();
  return attachments.find((it) => it.name === name)?.slotId ?? "";
}

async function lose(...files: ReadonlyArray<typeof FIRST>): Promise<void> {
  for (const file of files) {
    await vault.client.dispatch({
      method: "deleteBlob",
      storageKey: keyOf(file),
    });
  }
}

test("a check that finds every file does not draw the note for each of them", async () => {
  const note = await openNote(vault.client);
  let draws = 0;
  const unsubscribe = note.subscribe(() => {
    draws += 1;
  });
  await note.checkHeldAttachments();
  expect(shownFiles(note)).toEqual({
    "first.txt": [undefined, keyOf(FIRST)],
    "second.txt": [undefined, keyOf(SECOND)],
  });
  // One is for the opened note itself.
  expect(draws).toBeLessThanOrEqual(1);
  unsubscribe();
});

test("a lost file stays marked when the other one is attached again", async () => {
  await lose(FIRST, SECOND);
  const note = await openNote(vault.client);
  await note.checkHeldAttachments();
  await note.replaceAttachment(slotOf(note, "first.txt"), FIRST);
  expect(shownFiles(note)).toEqual({
    "first.txt": [undefined, keyOf(FIRST)],
    "second.txt": ["unavailable", undefined],
  });
});

test("the end of a sync looks only for the file that was lost", async () => {
  const checked: string[] = [];
  const { engine, report } = engineWithSync(vault.client, (command, send) => {
    if (command.method === "checkDocumentFiles") {
      checked.push(...command.files.map(({ contentSha256 }) => contentSha256));
    }
    return send(command);
  });
  await lose(FIRST);
  const note = await openNote(engine);
  await note.checkHeldAttachments();
  const unsubscribe = note.subscribe(() => {});
  checked.length = 0;
  report({
    pendingAttachmentSyncs: [{ documentId: "remote", localId: LOCAL_ID }],
  });
  report({});
  expect(checked).toEqual([sha256Hex(FIRST.bytes)]);
  unsubscribe();
});

test("a lost file that is back is not shown for the one that has replaced it", async () => {
  const newer = sha256Hex(upload("newer.txt").bytes);
  let isReplaced = false;
  let edit: (() => Promise<void>) | undefined;
  const racing = engineWithDispatch(vault.client, async (command, send) => {
    const answer = await send(command);
    if (command.method === "checkDocumentFiles" && edit) {
      const run = edit;
      edit = undefined;
      await run();
    }
    if (answer.kind !== "documentSessionSnapshot" || !isReplaced) return answer;
    const attachments = answer.snapshot.attachments.map((file) =>
      file.name === "first.txt" ? { ...file, contentSha256: newer } : file,
    );
    return { ...answer, snapshot: { ...answer.snapshot, attachments } };
  });
  await lose(FIRST);
  const note = await openNote(racing);
  await note.checkHeldAttachments();
  await vault.client.dispatch({
    bytes: FIRST.bytes,
    method: "writeBlob",
    storageKey: keyOf(FIRST),
  });
  // An edit of another device arrives during the check.
  edit = () => {
    isReplaced = true;
    return note.setText("Now with another file");
  };
  await note.checkHeldAttachments();
  expect(note.getSnapshot().attachments[0]?.contentSha256).toBe(newer);
  expect(shownFiles(note)).toEqual({
    "first.txt": ["unavailable", undefined],
    "second.txt": [undefined, keyOf(SECOND)],
  });
});

for (const [state, counts] of [
  ["held", { failedCount: 0, missingCount: 0, recoveredCount: 2 }],
  ["lost", { failedCount: 0, missingCount: 2, recoveredCount: 0 }],
  ["not-yet-here", { failedCount: 0, missingCount: 2, recoveredCount: 0 }],
  ["unreadable", { failedCount: 2, missingCount: 0, recoveredCount: 0 }],
  ["not answered", { failedCount: 2, missingCount: 0, recoveredCount: 0 }],
] as const) {
  test(`a restored version tells of its files that are ${state}`, async () => {
    const answering = engineWithDispatch(
      vault.client,
      async (command, send) => {
        if (command.method !== "checkDocumentFiles") return send(command);
        if (state === "not answered") throw new Error("the check failed");
        const files = command.files.map(({ slotId }) =>
          state === "held"
            ? { slotId, state, storageKey: "held" }
            : { slotId, state },
        );
        return { files, kind: "documentFilesChecked" };
      },
    );
    const note = await openNote(answering);
    const { attachments } = note.getSnapshot();
    const told: unknown[] = [];
    const isRestored = await note.restoreContent(
      { attachments, rows: [], structuredFields: {}, text: "As it was" },
      { onAttachmentsRestored: (result) => told.push(result) },
    );
    expect(isRestored).toBe(true);
    expect(told).toEqual([counts]);
  });
}
