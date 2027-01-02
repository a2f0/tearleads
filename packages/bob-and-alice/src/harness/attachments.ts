import { expect } from "bun:test";
import type { DocumentStore } from "@tearleads/client-sdk";
import type { Device } from "./device";
import { readDocument } from "./documentReads";
import { until } from "./until";
import type { SharedDocument, World } from "./world";

/** UTF-8 bytes of `text`, as an attachment's file contents. */
export function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

function decodeUtf8(bytes: Uint8Array | null): string | null {
  return bytes ? new TextDecoder().decode(bytes) : null;
}

/** Reads the document on `device` and leaves its store open. */
export async function openNote(
  world: World,
  device: Device,
  document: SharedDocument,
): Promise<DocumentStore> {
  const store = await readDocument(device, world.documentRef(document));
  if (!store) throw device.failure("cannot open the document");
  return store;
}

/** Detaches the file in `slotId` and waits until the API has no binding of it. */
export async function detachAttachmentAndWait(
  device: Device,
  store: Pick<DocumentStore, "removeAttachment">,
  documentId: string,
  slotId: string,
  label: string,
): Promise<void> {
  store.removeAttachment(slotId);
  await until(
    async () =>
      !(await listServerAttachmentSlotIds(device, documentId)).includes(slotId),
    label,
  );
  await device.idle();
}

/** The attachment slots the API holds bindings for, read past any cache. */
export async function listServerAttachmentSlotIds(
  device: Device,
  documentId: string,
): Promise<string[]> {
  const listed = await device.sdk.documents
    .workflowRuntime()
    .apiClient.listDocumentAttachments(documentId, { refresh: true });
  return (listed?.attachments ?? []).map(({ slotId }) => slotId);
}

/** Attaches one UTF-8 file to `store` and waits until the API holds its binding. */
export async function attachAndBind(
  device: Device,
  store: DocumentStore,
  documentId: string,
  name: string,
  content: string,
): Promise<string> {
  store.attachFiles([
    {
      bytes: bytesOf(content),
      mimeType: "text/plain",
      name,
    },
  ]);
  let slotId: string | undefined;
  await until(() => {
    slotId = store
      .getSnapshot()
      .attachments.find((item) => item.name === name)?.slotId;
    return slotId !== undefined;
  }, `${device.label} attachment slot ${name}`);
  if (!slotId) throw device.failure(`missing slot for ${name}`);
  const boundSlotId = slotId;
  await until(
    async () =>
      (await listServerAttachmentSlotIds(device, documentId)).includes(
        boundSlotId,
      ),
    `${device.label} binding for ${name}`,
  );
  await device.idle();
  expect(store.getSnapshot().attachmentStatusBySlotId[boundSlotId]).toBe(
    undefined,
  );
  return boundSlotId;
}

/**
 * Pulls `document` on `device` until `name` hydrates locally and returns its
 * UTF-8 text, failing after `timeoutMs`.
 */
export async function readAttachmentText(
  device: Device,
  worldRef: World,
  document: SharedDocument,
  name: string,
  timeoutMs?: number,
): Promise<string> {
  const store = await readDocument(device, worldRef.documentRef(document));
  if (!store) throw device.failure("cannot open the document");
  let storageKey: string | undefined;
  await until(
    async () => {
      const snapshot = store.getSnapshot();
      const slot = snapshot.attachments.find((item) => item.name === name);
      storageKey = slot
        ? snapshot.attachmentStorageKeyBySlotId[slot.slotId]
        : undefined;
      if (storageKey) return true;
      await store
        .requestRemoteSyncAndWait(new AbortController().signal)
        .catch(() => false);
      return false;
    },
    `${device.label} attachment ${name} to hydrate`,
    timeoutMs,
  );
  if (!storageKey) throw device.failure(`missing storage key for ${name}`);
  const text = decodeUtf8(await device.sdk.blobs.store.readBytes(storageKey));
  if (text === null) throw device.failure(`missing bytes for ${name}`);
  return text;
}
