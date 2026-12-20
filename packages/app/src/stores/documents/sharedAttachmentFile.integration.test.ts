import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  createEngineRuntimeShell,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  createEngineDocumentLinks,
  localAttachmentStorageKey,
} from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import {
  clearInMemoryTestEngineVaults,
  createInMemoryEngineClientFactory,
} from "../../../test/helpers/inMemoryEngineClientFactory";

type Dispatch = EngineClient["dispatch"];

const FOLDER_ID = "folder-shared-file";
const BYTES = new TextEncoder().encode("one file in two notes");
const STORAGE_KEY = localAttachmentStorageKey(sha256Hex(BYTES));
const UPLOAD = { bytes: BYTES, mimeType: "text/plain", name: "one.txt" };

const vaults = createInMemoryEngineClientFactory({ reopenable: true });

let client: EngineClient;
let tearleads: Tearleads;

async function openVault(): Promise<EngineClient> {
  const opened = await vaults.createEngineClient({
    dbName: "/shared-attachment-file.db",
    key: "k-test",
    persistence: "memory",
    scopeKey: "scope-test",
  });
  await opened.dispatch({ method: "migrateSchema" });
  return opened;
}

/** Closes the app and opens it again with the same database and files. */
async function restart(): Promise<void> {
  await client.close();
  client = await openVault();
}

beforeEach(async () => {
  client = await openVault();
  tearleads = createEngineRuntimeShell({
    apiBaseUrl: "http://localhost:3001",
    identityProvisioning: "manual",
  });
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Folder",
      id: FOLDER_ID,
      organizationId: "org-shared-file",
    },
  });
});

afterEach(async () => {
  tearleads.dispose();
  await client.close();
  clearInMemoryTestEngineVaults();
});

/** The same engine behind a `dispatch` that a test can watch or extend. */
function withDispatch(
  wrap: (
    command: Parameters<Dispatch>[0],
    send: Dispatch,
  ) => ReturnType<Dispatch>,
): EngineClient {
  return new Proxy(client, {
    get(target, key) {
      if (key === "dispatch") {
        return (command: Parameters<Dispatch>[0]) =>
          wrap(command, (inner) => target.dispatch(inner));
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function openNote(engine: EngineClient, localId: string) {
  const note = createEngineDocumentLinks(engine, tearleads, {
    dbStatus: "ready",
    execSql: async () => [],
  }).openDocument({
    containerId: FOLDER_ID,
    createIfMissing: true,
    documentId: null,
    initialDocumentKind: "note",
    initialText: localId,
    localId,
  });
  expect(await note.ensureInitialized()).toBe(true);
  return note;
}

async function readFile(): Promise<Uint8Array | null> {
  const read = await client.dispatch({
    method: "readBlob",
    storageKey: STORAGE_KEY,
  });
  return read.kind === "blobRead" ? read.bytes : null;
}

test("a file is attached although the last other note that named it goes in between", async () => {
  const first = await openNote(client, "note-first");
  await first.attachFiles([UPLOAD]);

  let goneInBetween = false;
  const racing = withDispatch(async (command, send) => {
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
  const second = await openNote(racing, "note-second");
  await second.attachFiles([UPLOAD]);

  expect(goneInBetween).toBe(true);
  expect(second.getSnapshot().attachments.map(({ name }) => name)).toEqual([
    "one.txt",
  ]);
  expect(await readFile()).toEqual(BYTES);
});

test("an attach that fails twice reports its error and names no file", async () => {
  let stored = 0;
  const losing = withDispatch(async (command, send) => {
    if (command.method === "writeBlob") stored += 1;
    if (command.method === "applyDocumentSessionEdit") {
      await send({ method: "deleteBlob", storageKey: STORAGE_KEY });
    }
    return send(command);
  });
  const note = await openNote(losing, "note-losing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("writeBlob");

  // At first, and once more after the file was lost.
  expect(stored).toBe(2);
  expect(note.getSnapshot().attachments).toEqual([]);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual({});
});

test("an attach that the document does not take reports it", async () => {
  let searches = 0;
  const refusing = withDispatch((command, send) => {
    if (command.method === "readBlob") searches += 1;
    return send(
      command.method === "applyDocumentSessionEdit"
        ? { method: "listContainers" }
        : command,
    );
  });
  const note = await openNote(refusing, "note-refusing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("did not take");

  expect(note.getSnapshot().attachments).toEqual([]);
  expect(searches).toBe(0);
});

test("a failed attach reports its own error, not that of the search for lost files", async () => {
  const failing = withDispatch((command, send) => {
    if (command.method === "applyDocumentSessionEdit") {
      return Promise.reject(new Error("the edit failed"));
    }
    if (command.method === "readBlob") {
      return Promise.reject(new Error("the search failed"));
    }
    return send(command);
  });
  const note = await openNote(failing, "note-failing");

  await expect(note.attachFiles([UPLOAD])).rejects.toThrow("the edit failed");
});

test("a replacement that fails twice leaves the slot with its file, across restarts", async () => {
  const written = await openNote(client, "note-replacing");
  await written.attachFiles([UPLOAD]);
  const { attachments } = written.getSnapshot();
  const slotId = attachments[0]?.slotId ?? "";
  await restart();

  const bytes = new TextEncoder().encode("a newer file");
  const storageKey = localAttachmentStorageKey(sha256Hex(bytes));
  const losing = withDispatch(async (command, send) => {
    if (command.method === "applyDocumentSessionEdit") {
      await send({ method: "deleteBlob", storageKey });
    }
    return send(command);
  });
  const note = await openNote(losing, "note-replacing");

  await expect(
    note.replaceAttachment(slotId, { ...UPLOAD, bytes }),
  ).rejects.toThrow("writeBlob");

  expect(note.getSnapshot().attachments).toEqual(attachments);
  expect(note.getSnapshot().attachmentStorageKeyBySlotId).toEqual({
    [slotId]: STORAGE_KEY,
  });

  await restart();
  const reopened = await openNote(client, "note-replacing");
  expect(reopened.getSnapshot().attachments).toEqual(attachments);
  expect(reopened.getSnapshot().attachmentStorageKeyBySlotId).toEqual({
    [slotId]: STORAGE_KEY,
  });
  expect(await readFile()).toEqual(BYTES);
});
