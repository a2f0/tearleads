import {
  getDocumentDekLogOperation,
  listDocumentAttachmentsOperation,
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import {
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import type { Device } from "./device";

const MAX_PREPARATION_STEPS = 500;

/**
 * Asks the API as `device`, beside its engine, which keeps what it has read. The
 * request passes the device's proxy like any other of its requests. Without a
 * `body` it is a GET.
 */
async function requestAs(
  device: Device,
  path: string,
  body?: object,
): Promise<Response> {
  for (let step = 0; step < MAX_PREPARATION_STEPS; step += 1) {
    const response = await fetch(new URL(path, device.transport.origin), {
      ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
      headers: {
        Authorization: `Bearer ${device.sdk.session.authToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
    });
    // The API checks a long history in steps, one for each request.
    if (response.status !== 202) return response;
    await response.body?.cancel();
  }
  throw device.failure(`gets no answer from ${path}`);
}

/** The status of the API's answer to a GET of `device`. */
export async function statusOf(device: Device, path: string): Promise<number> {
  const response = await requestAs(device, path);
  await response.body?.cancel();
  return response.status;
}

/** The decoded answer, or null if the API refuses it to `device`. */
async function served<T>(
  device: Device,
  path: string,
  decode: (value: unknown) => T,
  body?: object,
): Promise<T | null> {
  const response = await requestAs(device, path, body);
  if (response.ok) return decode(await response.json());
  await response.body?.cancel();
  return null;
}

/** The attachments of a document. */
export function servedAttachments(device: Device, documentId: string) {
  const list = listDocumentAttachmentsOperation.responses[200];
  return served(
    device,
    `/documents/${documentId}/attachments`,
    (value) => list.parse(value).attachments,
  );
}

/** The signed log of a document's content keys. */
export function servedDekLog(device: Device, documentId: string) {
  const log = getDocumentDekLogOperation.responses[200];
  return served(device, `/documents/${documentId}/dek-log`, (value) =>
    log.parse(value),
  );
}

function projectionOf<T>(
  batch:
    | readonly ({ readonly projection: T } | { readonly failure: object })[]
    | null,
): T | null {
  const item = batch?.[0];
  return item && "projection" in item ? item.projection : null;
}

/** What a writer of a document gets: its manifest, keys, and folders. */
export function servedDocument(device: Device, documentId: string) {
  return served(
    device,
    queryDocumentWriterProjectionsOperation.path,
    (value) => projectionOf(decodeDocumentWriterProjectionBatch(value)),
    { documentIds: [documentId] },
  );
}

/** What a writer of a folder gets: its path and keys. */
export function servedContainer(device: Device, containerId: string) {
  return served(
    device,
    queryContainerWriterProjectionsOperation.path,
    (value) => projectionOf(decodeContainerWriterProjectionBatch(value)),
    { containerIds: [containerId] },
  );
}
