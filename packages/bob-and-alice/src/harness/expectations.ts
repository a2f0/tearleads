import { expect } from "bun:test";
import type { Device } from "./device";
import {
  localDocumentText,
  readPreparedDocument,
  readText,
} from "./documentReads";
import { reportOldText } from "./oldTextReport";
import { addsOnly } from "./refusedEdits";
import { trace } from "./trace";
import type { SharedDocument, World } from "./world";
import { installsOf } from "./worldHelpers";

/**
 * Fails if `text` is neither one of those that `device` `mayHave`, nor one of its
 * own edits of them that it could not send.
 */
export function assertNoLeak(
  world: World,
  document: SharedDocument,
  device: Device,
  text: string | null,
  mayHave: readonly string[] = world.model.textsVisibleWithoutAccess(
    device.userId,
    document.documentId,
  ),
): void {
  // An empty local shell contains no disclosed plaintext. Current readers
  // still have to match the exact latest text, including intentional empties.
  const allowed = new Set<string | null>([null, "", ...mayHave]);
  const kept = world.refusedEdits.on(device, document.documentId);
  const own =
    text !== null &&
    (kept.texts.has(text) ||
      [...allowed].some(
        (known) => known !== null && addsOnly(kept.lines, text, known),
      ));
  expect({
    device: device.label,
    text,
    leaked: !allowed.has(text) && !own,
  }).toEqual({
    device: device.label,
    text,
    leaked: false,
  });
}

/** Checks one removed device without waking other intentionally idle devices. */
export async function expectNoLeak(
  world: World,
  document: SharedDocument,
  device: Device,
): Promise<void> {
  assertNoLeak(
    world,
    document,
    device,
    await readText(device, world.documentRef(document)),
  );
}

/**
 * Reads `document` on a device that may read it, and expects the latest text. A
 * device whose user may not write may add the lines of its own refused edits, but
 * they never excuse a newer text that it does not show.
 */
async function expectLatestText(
  world: World,
  document: SharedDocument,
  device: Device,
): Promise<void> {
  const readAt = performance.now();
  const store = await readPreparedDocument(device, world.documentRef(document));
  const text = store?.getSnapshot().text ?? null;
  trace(`${device.label} canRead=true read=${text}`);
  const expected = world.model.latestText(document.documentId);
  const kept = world.refusedEdits.on(device, document.documentId);
  const mayShowOwn =
    text !== null &&
    !world.model.canWrite(device.userId, document.documentId) &&
    addsOnly(kept.lines, text, expected);
  if (text === expected || mayShowOwn) return;
  throw new Error(
    await reportOldText({
      device,
      document,
      expected,
      readAt,
      store,
      text,
      world,
    }),
  );
}

/**
 * Reads `document` on every device of every user and compares each result
 * with the model: a current reader sees the latest text, and anyone else
 * sees nothing written after they lost access. A non-writer may also show
 * the lines of its own refused edits of this document: a reader between those of
 * the latest text, and anyone else also alone. Restored writers must converge.
 * A device that `isAway` names is not asked to sync and need not be up to date,
 * whoever has it: it may hold what its user could read at any time, and its own
 * edits.
 */
export async function expectAccess(
  world: World,
  document: SharedDocument,
  isAway: (device: Device) => boolean = () => false,
): Promise<void> {
  const { documentId } = document;
  const checks: Array<Promise<void>> = [];
  for (const user of world.allUsers) {
    const canRead = world.model.canRead(user.userId, documentId);
    for (const device of user.devices) {
      const away = isAway(device);
      if (canRead && !away) {
        checks.push(expectLatestText(world, document, device));
        continue;
      }
      const read = away
        ? localDocumentText(device, documentId)
        : readText(device, world.documentRef(document));
      checks.push(
        read.then((text) => {
          trace(`${device.label} canRead=${canRead} read=${text}`);
          assertNoLeak(world, document, device, text);
        }),
      );
    }
  }
  const results = await Promise.allSettled(checks);
  const failures = results
    .filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    .map((result) => result.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `${failures.length} devices failed access expectations`,
    );
  }
}

/** An honest API must never trip a device's trust-boundary checks. */
export function expectNoSecurityIncidents(world: World): void {
  for (const user of world.allUsers) {
    for (const device of installsOf(user)) {
      expect({ device: device.label, incidents: device.incidents }).toEqual({
        device: device.label,
        incidents: [],
      });
    }
  }
}

/** Summarizes pending-write rows for `localId` (optionally filtered by `objectKind`). */
export async function pendingWriteSummariesFor(
  device: Device,
  localId: string,
  objectKind?: "container" | "document",
) {
  const pending = await device.sdk.containerContents
    .documentQueries()
    .listPendingWrites();
  return pending
    .filter(
      (item) =>
        item.localId === localId &&
        (objectKind === undefined || item.objectKind === objectKind),
    )
    .map(({ category, primaryRefusalCode, status }) => ({
      category,
      primaryRefusalCode,
      status,
    }));
}
