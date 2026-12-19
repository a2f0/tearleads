import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import { bytesOf } from "../harness/attachments";
import type { Device } from "../harness/device";
import { readDocument } from "../harness/documentReads";
import { keepWasmEngineHost } from "../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import { type User, World } from "../harness/world";

// An imported file's document waits for the file, so that both go out in one
// update. These scenarios let that wait run out by moving the clock, which the
// native host reads from the operating system instead of from Bun.
keepWasmEngineHost("setSystemTime must move the engine's clock");

const FILE_NAME = "report.pdf";
const FILE_BODY = "%PDF-1.4 the body of the report";
/** `MAX_BIRTH_HOLD_MS` in the engine. */
const LONGEST_WAIT_MS = 2 * 60_000;

let world: World | null = null;
afterEach(() => {
  setSystemTime();
  world?.dispose();
  world = null;
});

interface RunningImport {
  readonly alice: User;
  readonly first: Device;
  readonly localId: string;
  readonly second: Device;
  readonly store: DocumentStore;
  readonly world: World;
}

/** An import that has made its document and still reads its file. */
async function startImport(): Promise<RunningImport> {
  world = await World.create();
  const alice = await world.register("alice");
  const second = await world.newDevice(alice);
  const first = alice.devices[0];
  if (!first) throw new Error("Expected the first device");
  await first.idle();
  const localId = crypto.randomUUID();
  const store = first.sdk.containerContents.documentLinks().openDocument({
    containerId: first.rootContainerId,
    deferInitialUpdate: true,
    initialDocumentKind: "pdf",
    initialStructuredFields: { fileName: FILE_NAME },
    initialText: "",
    localId,
  });
  await store.ensureInitialized();
  await first.idle();
  expect(await documentIdOf(first, localId)).toBeNull();
  return { alice, first, localId, second, store, world };
}

async function attachFile(store: DocumentStore): Promise<void> {
  await store.attachFiles([
    { bytes: bytesOf(FILE_BODY), mimeType: "application/pdf", name: FILE_NAME },
  ]);
}

async function documentIdOf(
  device: Device,
  localId: string,
): Promise<string | null> {
  const queries = device.sdk.containerContents.documentQueries();
  return (await queries.loadDocumentSummary(localId))?.documentId ?? null;
}

async function syncStatusOf(device: Device, localId: string) {
  const queries = device.sdk.containerContents.documentQueries();
  return (await queries.loadDocumentSyncState(localId))?.status;
}

/** Syncs `device` until the server knows the document. */
async function sentBy(device: Device, localId: string): Promise<string> {
  let documentId: string | null = null;
  await until(async () => {
    await device.sdk.containerContents.discoverContainerDocuments(
      device.rootContainerId,
    );
    await device.idle();
    documentId = await documentIdOf(device, localId);
    return documentId !== null;
  }, `${device.label} to send the document`);
  if (documentId === null) throw new Error("Expected a server document");
  return documentId;
}

/** Reads the document on `device` until `matches` holds for it. */
async function readUntil(
  device: Device,
  documentId: string,
  matches: (store: DocumentStore) => boolean | Promise<boolean>,
): Promise<void> {
  const ref = { containerIds: [device.rootContainerId], documentId };
  await until(async () => {
    const store = await readDocument(device, ref);
    if (!store) return false;
    await store
      .requestRemoteSyncAndWait(new AbortController().signal)
      .catch(() => false);
    return matches(store);
  }, `${device.label} to read the document`);
}

async function holdsFile(device: Device, store: DocumentStore) {
  const { attachments, attachmentStorageKeyBySlotId } = store.getSnapshot();
  const slot = attachments.find(({ name }) => name === FILE_NAME);
  const key = slot ? attachmentStorageKeyBySlotId[slot.slotId] : undefined;
  const bytes = key ? await device.sdk.blobs.store.readBytes(key) : null;
  return bytes !== null && new TextDecoder().decode(bytes) === FILE_BODY;
}

/** How often `device` asked the server to create a document. */
function creations(device: Device): number {
  return device.transport.history.filter(
    ({ method, path }) => method === "POST" && path.endsWith("/documents"),
  ).length;
}

function hasFileName(copy: DocumentStore): boolean {
  const { fileName } = copy.getSnapshot().structuredFields;
  return fileName === FILE_NAME;
}

test("an import that the app's end cut short is sent with the text typed since", async () => {
  const { alice, first, localId, second, world } = await startImport();
  const restarted = await world.restartDevice(alice, first);
  const store = restarted.sdk.documents.open(
    { containerId: restarted.rootContainerId, localId },
    { createIfMissing: false },
  );
  await store.ensureInitialized();
  await store.setText("a remark on the report");
  await restarted.idle();
  // Another tab may still be importing, so the start alone releases nothing.
  expect(await documentIdOf(restarted, localId)).toBeNull();
  expect(await syncStatusOf(restarted, localId)).toBe("local-only");

  setSystemTime(new Date(Date.now() + LONGEST_WAIT_MS));
  const later = await world.restartDevice(alice, restarted);
  const documentId = await sentBy(later, localId);
  await readUntil(
    second,
    documentId,
    (copy) => copy.getSnapshot().text === "a remark on the report",
  );
  expect(await syncStatusOf(later, localId)).toBe("synced");
  expect(creations(later)).toBe(1);
  expectNoSecurityIncidents(world);
}, 180_000);

test("an import that outlasts the wait sends its file after the document", async () => {
  const { alice, first, localId, second, store, world } = await startImport();
  setSystemTime(new Date(Date.now() + LONGEST_WAIT_MS));
  const documentId = await sentBy(first, localId);
  await readUntil(second, documentId, hasFileName);

  // The import ends, and the app closes before the file is uploaded.
  first.setOnline(false);
  await attachFile(store);
  const restarted = await world.restartDevice(alice, first);
  await restarted.idle();
  await readUntil(second, documentId, (copy) => holdsFile(second, copy));
  expect(creations(restarted)).toBe(1);
  expectNoSecurityIncidents(world);
}, 180_000);

test("an import whose file cannot be read sends its document at once", async () => {
  const { first, localId, second, store, world } = await startImport();
  const unreadable = new File([FILE_BODY], FILE_NAME);
  Object.defineProperty(unreadable, "slice", {
    value: () => ({
      arrayBuffer: () => Promise.reject(new Error("the file is gone")),
    }),
  });
  const attach = async () =>
    store.attachFiles([
      { bytes: unreadable, mimeType: "application/pdf", name: FILE_NAME },
    ]);
  await expect(attach()).rejects.toThrow("the file is gone");
  // What the app's import does when its attach fails.
  await store.attachFiles([]);

  const documentId = await sentBy(first, localId);
  await readUntil(second, documentId, hasFileName);
  expect(store.getSnapshot().attachments).toEqual([]);
  expect(creations(first)).toBe(1);
  expectNoSecurityIncidents(world);
}, 180_000);

test("an ordinary import sends its document once, with the file", async () => {
  const { first, localId, second, store, world } = await startImport();
  const before = first.transport.history.length;
  await attachFile(store);
  const documentId = await sentBy(first, localId);
  await readUntil(second, documentId, (copy) => holdsFile(second, copy));
  const sent = first.transport.history
    .slice(before)
    .filter(({ body }) => JSON.stringify(body ?? "").includes("Updates"));
  expect(creations(first)).toBe(1);
  expect(
    sent.filter(({ path }) => path.endsWith(`/documents/${documentId}/sync`)),
  ).toEqual([]);
  expectNoSecurityIncidents(world);
}, 180_000);
