import { expect } from "bun:test";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import {
  encodeVersionVectorCounters,
  mergeVersionVectors,
} from "../../harness/versionVectors";
import type { Folder, SharedDocument, User, World } from "../../harness/world";
import { openLinkedTeamAndHandoffDocument } from "../scenarioSetup.testUtils";

const VOIDED = "Documents: sync update voided";

/**
 * How many updates a device voided because their contents disagree with the
 * span they declare. An update that it cannot decrypt does not count, so a
 * forgery that is broken in another way does not pass for a false span.
 */
export function voidReports(device: {
  readonly errors: readonly {
    readonly cause: unknown;
    readonly message: unknown;
  }[];
}): number {
  return device.errors.filter(
    ({ cause, message }) =>
      message === VOIDED &&
      typeof cause === "object" &&
      cause !== null &&
      Reflect.get(cause, "stage") === "loro_metadata",
  ).length;
}

function overclaimSpan({
  end,
  start,
}: {
  readonly end: string;
  readonly start: string;
}): { readonly end: string; readonly start: string } {
  return {
    end: mergeVersionVectors([end, encodeVersionVectorCounters({ "4242": 7 })]),
    start,
  };
}

/** The ids of the updates one request sent, in order. */
export function requestUpdateIds({
  body,
}: {
  readonly body: unknown;
}): string[] {
  return typeof body === "object" &&
    body !== null &&
    "outgoingUpdates" in body &&
    Array.isArray(body.outgoingUpdates)
    ? body.outgoingUpdates.map((update: { id: string }) => update.id)
    : [];
}

/** The ids of the updates a device sent after `from` exchanges, in order. */
export function sentUpdateIds(device: Device, from: number): string[] {
  return device.transport.history.slice(from).flatMap(requestUpdateIds);
}

/**
 * Queues a document edit offline on `offline`, restarts it, forges the queued
 * update's declared span with an unbacked counter, brings the restarted device
 * online, and flushes the update to the API.
 */
export async function queueAndSendForgedDocumentEdit(
  world: World,
  author: User,
  offline: Device,
  document: SharedDocument,
  forgedText: string,
  options: {
    readonly assertForgedCount: (count: number) => void;
    readonly forgeSpan?: (span: {
      readonly end: string;
      readonly start: string;
    }) => { readonly end: string; readonly start: string };
  },
): Promise<{
  readonly liar: Device;
  readonly sentBefore: number;
}> {
  const liarStore = await readDocument(offline, world.documentRef(document));
  if (!liarStore) throw offline.failure("cannot open the document");
  offline.setOnline(false);
  await liarStore.setText(forgedText);
  const liar = await world.restartDevice(author, offline, false);
  const forgedCount = await liar.forgeQueuedUpdateSpans(
    options.forgeSpan ?? overclaimSpan,
  );
  options.assertForgedCount(forgedCount);
  const sentBefore = liar.transport.history.length;
  liar.setOnline(true);
  await readDocument(liar, world.documentRef(document));
  await liar.idle();
  return { liar, sentBefore };
}

/**
 * Queues a folder rename offline on `offline`, restarts it, forges the queued
 * metadata update's declared span, brings the restarted device online, and
 * flushes the rename to the API.
 */
export async function queueAndSendForgedFolderRename(
  world: World,
  author: User,
  offline: Device,
  folderId: string,
  forgedName: string,
  assertForgedCount: (count: number) => void,
): Promise<{
  readonly liar: Device;
  readonly sentBefore: number;
}> {
  offline.setOnline(false);
  expect(
    await (await offline.tree()).renameContainer(folderId, forgedName),
  ).not.toBeNull();
  const liar = await world.restartDevice(author, offline, false);
  const forgedCount = await liar.forgeQueuedUpdateSpans(
    overclaimSpan,
    "container-metadata",
  );
  assertForgedCount(forgedCount);
  const sentBefore = liar.transport.history.length;
  liar.setOnline(true);
  await (await liar.tree()).refresh();
  await liar.idle();
  return { liar, sentBefore };
}

/**
 * Sets up the two-folder linked document shared with Bob, verifies Bob reads
 * `initialText`, and has Alice push an offline forged-span edit (`forgedText`).
 */
export async function setupVoidedSpanUnlinkFixture(
  world: World,
  options: {
    readonly initialText: string;
    readonly forgedText: string;
    readonly assertForgedCount: (count: number) => void;
  },
): Promise<{
  readonly bob: User;
  readonly handoff: Folder;
  readonly document: SharedDocument;
  readonly reader: Device;
  readonly liar: Device;
}> {
  const {
    alice,
    aliceDevice,
    bob,
    bobDevice: reader,
    document,
    handoff,
  } = await openLinkedTeamAndHandoffDocument(world, options.initialText);
  expect(await readText(reader, world.documentRef(document))).toBe(
    options.initialText,
  );
  const { liar } = await queueAndSendForgedDocumentEdit(
    world,
    alice,
    aliceDevice,
    document,
    options.forgedText,
    { assertForgedCount: options.assertForgedCount },
  );
  return { bob, document, handoff, liar, reader };
}
