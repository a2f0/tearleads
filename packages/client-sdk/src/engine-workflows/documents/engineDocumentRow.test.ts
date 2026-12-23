import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type NativeEngineHost,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import type { DocumentRow } from "../../data/documents/documentRowTypes";
import { writerByPeerId } from "../../data/documents/editAttribution";
import type { DocumentAttributionInterval } from "../../data/documents/editAttributionTypes";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "../../engine";
import { openEngineDocumentHistory } from "./engineDocumentHistory";
import { mapEngineDocumentRow } from "./engineDocumentRow";
import {
  createInitialEngineDocumentSnapshot,
  mapEngineSessionToDocumentSnapshot,
} from "./engineDocumentStoreHelpers";

const LOCAL_ID = "contact-1";
const ADA = "user-ada";
const BEN = "user-ben";
/** Whom Ben's device names in the row. Nothing signed says so. */
const CLAIMED = "user-carla";
const ADDRESS = {
  countryCode: "CH",
  extendedAddress: "2nd floor",
  label: "Home",
  locality: "Basel",
  postalCode: "4051",
  region: "BS",
  street: "Main street 1",
};
const BY_ADA = {
  countryCode: ADA,
  extendedAddress: ADA,
  label: ADA,
  locality: ADA,
  postalCode: ADA,
  region: ADA,
  street: ADA,
};

let engine: NativeEngineHost;
let client: EngineClient;
/** Counts the writes, because the time of each has to differ from the last one. */
let written = 0;

/** What the document store shows after `browser` has written `fields` into the row. */
function writeRow(
  browser: string,
  userId: string,
  fields: Record<string, string>,
): DocumentRow | undefined {
  engine.openDocumentSession({
    createIfMissing: true,
    documentKind: "contact",
    localId: LOCAL_ID,
    runtimePeerSeed: browser,
    userId,
  });
  written += 1;
  const session = engine.applyDocumentSessionEdit({
    edit: {
      at: `2026-01-01T00:00:0${written}.000Z`,
      fields,
      kind: "upsertRow",
      rowId: "home",
      userId,
    },
    localId: LOCAL_ID,
  });
  engine.closeDocumentSession(LOCAL_ID);
  const { rows } = mapEngineSessionToDocumentSnapshot(
    session,
    createInitialEngineDocumentSnapshot({
      documentId: null,
      documentKind: "contact",
      userId,
    }),
    {
      attachmentStatusBySlotId: {},
      attachmentStorageKeyBySlotId: {},
      currentAuthorId: userId,
      syncing: false,
    },
  );
  return rows[0];
}

/** The history's operations, with the first peer's signed by Ada and all others by Ben. */
async function signedByAdaAndBen() {
  const { history } = await openEngineDocumentHistory(client, LOCAL_ID);
  if (!history) throw new Error("the document has no history");
  const first = history.stops[0]?.peerId;
  const segments = history.stops.map(
    (stop): DocumentAttributionInterval => ({
      authorityKind: "direct",
      endCounter: stop.endCounter,
      peerId: stop.peerId,
      startCounter: stop.startCounter,
      writerKeyFingerprint: stop.peerId === first ? "key-ada" : "key-ben",
      writerUserId: stop.peerId === first ? ADA : BEN,
    }),
  );
  expect(new Set(segments.map(({ peerId }) => peerId)).size).toBe(2);
  return { history, segments };
}

/** Whom the app names for the row and for each of its cells. */
function writersOf(
  row: DocumentRow | undefined,
  segments: ReadonlyArray<DocumentAttributionInterval>,
) {
  if (!row) throw new Error("the document has no row");
  const byPeer = writerByPeerId(segments);
  const writer = (peer: string | null | undefined) =>
    byPeer.get(peer ?? "")?.writerUserId ?? null;
  return {
    cells: Object.fromEntries(
      Object.keys(row.fields).map((key) => [
        key,
        writer(row.fieldEditors[key]),
      ]),
    ),
    created: writer(row.createdByPeer),
    updated: writer(row.updatedByPeer),
  };
}

beforeEach(() => {
  written = 0;
  engine = openNativeMemoryEngine();
  engine.migrateSchema();
  client = createEngineClient(createDirectEngineTransport(engine));
});

afterEach(() => {
  client.close();
  engine.close();
});

test("a row names the writer of each cell and of its creation and last change", async () => {
  const added = writeRow("the browser of Ada", ADA, ADDRESS);
  const changed = writeRow("the browser of Ben", CLAIMED, { locality: "Bern" });
  const { segments } = await signedByAdaAndBen();

  expect(writersOf(added, segments)).toEqual({
    cells: BY_ADA,
    created: ADA,
    updated: ADA,
  });
  expect(writersOf(changed, segments)).toEqual({
    cells: { ...BY_ADA, locality: BEN },
    created: ADA,
    updated: BEN,
  });
});

test("the stored document holds the row as the open one does", () => {
  writeRow("the browser of Ada", ADA, ADDRESS);
  const row = writeRow("the browser of Ben", CLAIMED, { locality: "Bern" });

  const { state } = engine.getSliceSnapshot("document-session", {
    localId: LOCAL_ID,
  });

  expect(state.document?.rows.map(mapEngineDocumentRow)).toEqual(
    row ? [row] : [],
  );
  expect(row?.fieldEditors).toContainAllKeys(Object.keys(ADDRESS));
});

test("an earlier version names the writers that its cells had then", async () => {
  writeRow("the browser of Ada", ADA, ADDRESS);
  writeRow("the browser of Ben", CLAIMED, { locality: "Bern" });
  const { history, segments } = await signedByAdaAndBen();

  const last = history.stops.length - 1;
  await history.ensureStopLoaded?.(last - 1);
  await history.ensureStopLoaded?.(last);

  expect(writersOf(history.viewAt(last).rows[0], segments)).toEqual({
    cells: { ...BY_ADA, locality: BEN },
    created: ADA,
    updated: BEN,
  });
  expect(writersOf(history.viewAt(last - 1).rows[0], segments)).toEqual({
    cells: BY_ADA,
    created: ADA,
    updated: ADA,
  });
});

test("nobody is named for a peer that no signed update covers", async () => {
  writeRow("the browser of Ada", ADA, ADDRESS);
  const row = writeRow("the browser of Ben", CLAIMED, { locality: "Bern" });
  const { segments } = await signedByAdaAndBen();
  const ofAda = segments.filter((segment) => segment.writerUserId === ADA);

  // The row says who wrote it, but only the device that wrote it says so.
  expect(row).toMatchObject({ createdBy: ADA, updatedBy: CLAIMED });
  expect(writersOf(row, ofAda)).toEqual({
    cells: { ...BY_ADA, locality: null },
    created: ADA,
    updated: null,
  });
});
