import type { DocumentStore } from "@tearleads/client-sdk";
import { sha256Hex } from "@tearleads/crypto";
import { bytesOf, openNote, readAttachmentText } from "../harness/attachments";
import type { Device } from "../harness/device";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import type { SharedDocument, World } from "../harness/world";
import { originalDevice } from "../harness/worldTypes";

export const NAME = "card.txt";

/** The note's only file, as a person picks it. */
export function fileOf(content: string) {
  return { bytes: bytesOf(content), mimeType: "text/plain", name: NAME };
}

export const hashOf = (content: string): string => sha256Hex(bytesOf(content));

/** The hash of the only file that the note names. */
export const namedHash = (store: DocumentStore): string | undefined =>
  store.getSnapshot().attachments[0]?.contentSha256;

/** Alice's note, open on the device that made it. */
export async function noteOnFirstDevice(current: World) {
  const alice = await current.register("alice");
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Cards",
  );
  const document = await current.createDocument(alice, folder, "v1");
  const device = originalDevice(alice);
  const store = await openNote(current, device, document);
  return { alice, current, device, document, store };
}

export const isBind = ({ method, path }: ObservedRequest): boolean =>
  method === "POST" && path.endsWith("/attachment-bindings");

/** What `device` sent since `start` to store a file on the API. */
export const uploadsSince = (device: Device, start: number): string[] =>
  device.transport.history
    .slice(start)
    .filter(
      (request) =>
        isBind(request) ||
        (request.method === "POST" &&
          request.path === "/blobs/stages/multipart"),
    )
    .map(({ method, path }) => `${method} ${path}`);

/** Changes the connection of `device`, and of the note it has open, as the app does. */
export function setOnline(
  device: Device,
  store: DocumentStore,
  document: SharedDocument,
  online: boolean,
): void {
  device.setOnline(online);
  store.updateRuntime(
    device.sdk.documents.workflowRuntime(document.containerId),
  );
}

async function boundBlobId(
  device: Device,
  documentId: string,
  slotId: string,
): Promise<string | undefined> {
  const listed = await device.sdk.documents
    .workflowRuntime()
    .apiClient.listDocumentAttachments(documentId, { refresh: true });
  return listed?.attachments.find((binding) => binding.slotId === slotId)
    ?.blobId;
}

/** Replaces a file and waits until the API has the new one. */
export async function replaceAndBind(
  device: Device,
  store: DocumentStore,
  documentId: string,
  slotId: string,
  content: string,
): Promise<void> {
  const before = await boundBlobId(device, documentId, slotId);
  await store.replaceAttachment(slotId, fileOf(content));
  await until(async () => {
    const now = await boundBlobId(device, documentId, slotId);
    return now !== undefined && now !== before;
  }, `${device.label} to upload "${content}"`);
  await device.idle();
}

/** Waits until `device` holds `content` as the note's file. */
export async function expectFile(
  world: World,
  device: Device,
  document: SharedDocument,
  content: string,
): Promise<void> {
  await until(
    async () =>
      (await readAttachmentText(device, world, document, NAME)) === content,
    `${device.label} to hold "${content}"`,
  );
}
