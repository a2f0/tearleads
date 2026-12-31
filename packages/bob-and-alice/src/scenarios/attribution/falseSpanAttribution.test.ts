import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { DocumentVerifiedAttributionSpan } from "@tearleads/client-sdk";
import {
  buildVerifiedDocumentInfoRemoteDetails,
  listEngineDocumentFinalVoidUpdateIds,
  runEngineReadDocumentAccess,
} from "@tearleads/client-sdk/engine-workflows";
import type { Device } from "../../harness/device";
import { readDocument, readText } from "../../harness/documentReads";
import {
  engineHostForNewDevices,
  keepWasmEngineHost,
} from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { documentWrite } from "../../harness/transport";
import {
  encodeVersionVectorCounters,
  mergeVersionVectors,
} from "../../harness/versionVectors";
import {
  primary,
  type SharedDocument,
  type User,
  World,
} from "../../harness/world";

// The scenario moves the clock two minutes on with `setSystemTime` and
// checks what the engine then dates. The WASM host reads `Date.now()`;
// `tearleads-native` reads the operating system's clock, which Bun's test
// clock does not move, so on native the dated change would not move either.
keepWasmEngineHost("setSystemTime must move the engine's clock");

let world: World | null = null;
afterEach(() => {
  setSystemTime();
  world?.dispose();
  world = null;
});

/** How far past its upload a change's time may be before History says so. */
const CLOCK_AHEAD_NOTICE_MS = 60_000;

interface CreditedRun {
  readonly peerId: string;
  readonly startCounter: number;
  readonly endCounter: number;
  readonly writerUserId: string;
}

async function readLocalAttribution(device: Device, localId: string) {
  const res = await device.engine.dispatch({
    method: "listDocumentAttribution",
    params: { localId },
  });
  if (res.kind !== "documentAttribution") {
    throw new Error(`Expected documentAttribution, got ${res.kind}`);
  }
  return res.result;
}

async function readSessionSliceAttribution(device: Device, localId: string) {
  const res = await device.engine.dispatch({
    method: "getSliceSnapshot",
    params: { localId },
    slice: "document-session",
  });
  if (
    res.kind !== "sliceSnapshot" ||
    res.snapshot.slice !== "document-session"
  ) {
    throw new Error("Expected document-session slice snapshot");
  }
  return {
    peerWriters: res.snapshot.state.peerWriters,
    spans: res.snapshot.state.attributionSpans,
  };
}

async function readHistorySliceSpans(device: Device, localId: string) {
  const res = await device.engine.dispatch({
    method: "getSliceSnapshot",
    params: { localId },
    slice: "document-history",
  });
  if (
    res.kind !== "sliceSnapshot" ||
    res.snapshot.slice !== "document-history"
  ) {
    throw new Error("Expected document-history slice snapshot");
  }
  return res.snapshot.state.attributionSpans;
}

function covering<T extends CreditedRun>(
  runs: readonly T[],
  peerId: string,
  counter: number,
): T[] {
  return runs.filter(
    (run) =>
      run.peerId === peerId &&
      run.startCounter <= counter &&
      counter < run.endCounter,
  );
}

/** Who each source credits with operation `counter` of `peerId`. */
function creditedWith(
  runs: readonly CreditedRun[],
  peerId: string,
  counter: number,
): string[] {
  return covering(runs, peerId, counter).map((run) => run.writerUserId);
}

/** The ids of the updates a device sent after `from` exchanges, in order. */
function sentUpdateIds(device: Device, from: number): string[] {
  return device.transport.history
    .slice(from)
    .flatMap(({ body }) =>
      typeof body === "object" &&
      body !== null &&
      "outgoingUpdates" in body &&
      Array.isArray(body.outgoingUpdates)
        ? body.outgoingUpdates.map((update: { id: string }) => update.id)
        : [],
    );
}

/** The status and code of each write of `documentId` after `from` exchanges. */
function documentWrites(device: Device, documentId: string, from: number) {
  return device.transport.history
    .slice(from)
    .filter(documentWrite(documentId))
    .map(({ errorCode, status }) => ({ errorCode, status }));
}

function assertZeroAttributionHttpRequests(devices: readonly Device[]): void {
  for (const device of devices) {
    const attributionCalls = device.transport.history.filter((entry) =>
      entry.path.includes("/attribution"),
    );
    expect(attributionCalls).toEqual([]);
  }
}

/**
 * `forger` queues an edit offline and, on the next start, signs it with a
 * declared span that also claims `peerId`'s counters from `next` on, which
 * that peer's writer has not made yet. Returns the forged update's id and
 * the forger's document writes.
 */
async function forgeSpanOnPeer(input: {
  readonly document: SharedDocument;
  readonly forger: Device;
  readonly next: number;
  readonly peerId: string;
  readonly text: string;
  readonly user: User;
  readonly world: World;
}) {
  const { document, forger, next, peerId, world } = input;
  const ref = world.documentRef(document);
  const store = await readDocument(forger, ref);
  if (!store) throw forger.failure("cannot open the document");
  forger.setOnline(false);
  await store.setText(input.text);
  const liar = await world.restartDevice(input.user, forger, false);
  expect(
    await liar.forgeQueuedUpdateSpans(({ end, start }) => ({
      end: mergeVersionVectors([
        end,
        encodeVersionVectorCounters({ [peerId]: next + 64 }),
      ]),
      start: mergeVersionVectors([
        start,
        encodeVersionVectorCounters({ [peerId]: next }),
      ]),
    })),
  ).toBe(1);
  const sentBefore = liar.transport.history.length;
  liar.setOnline(true);
  await readDocument(liar, ref);
  await liar.idle();
  const [forgedId] = sentUpdateIds(liar, sentBefore);
  if (!forgedId) throw new Error("Expected the forged update to be sent");
  return {
    device: liar,
    forgedId,
    writes: documentWrites(liar, document.documentId, sentBefore),
  };
}

// A writer signs an update whose declared span claims operations of another
// device's peer that the peer has not made yet. Every reader's Rust pull judge
// voids the forged update before writing `document_verified_attribution`. When
// Bob later uploads his real edit covering those counters, the local SQLite
// attribution ledger automatically credits Bob's valid update — and bounds
// History's upload time by Bob's real upload timestamp — with zero HTTP
// attribution requests, both online and offline.
test("local attribution ledger ignores void overclaims, credits Bob's later valid update, and makes zero HTTP attribution calls", async () => {
  expect(engineHostForNewDevices()).toBe("wasm");
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "seed\n");
  await world.shareWithUser(alice, folder, bob);
  const reader = bob.devices[0];
  if (!reader) throw new Error("Expected Bob's device");
  await world.editDocument(bob, document, "seed\nbob\n", reader);

  const localId = await reader.sdk.documents.findLocalIdByDocumentId(
    document.documentId,
  );
  if (!localId) throw new Error("Expected Bob's local record");

  const initialAttribution = await readLocalAttribution(reader, localId);
  const [bobRun] = initialAttribution.spans.filter(
    (run) => run.writerUserId === bob.userId,
  );
  if (!bobRun) throw new Error("Expected a span of Bob's edit");
  const bobPeer = bobRun.peerId;
  const next = bobRun.endCounter;

  // Another user's claim on Bob's next operations is refused outright: Bob
  // owns his peer, so the API never stores it.
  const alicesDevice = alice.devices[0];
  if (!alicesDevice) throw new Error("Expected Alice's device");
  const refused = await forgeSpanOnPeer({
    document,
    forger: alicesDevice,
    next,
    peerId: bobPeer,
    text: "seed\nbob\nalice\n",
    user: alice,
    world,
  });
  expect(refused.writes.length).toBeGreaterThan(0);
  expect(
    refused.writes.every(
      ({ errorCode, status }) =>
        status === 409 && errorCode === "document_sync_peer_owned",
    ),
  ).toBe(true);
  // Her device keeps trying. Once Bob's other device has committed the claimed
  // operations, any writer may assert them again, so the API would store her
  // update after all, as a second void one.
  primary(alice).setOnline(false);

  // Bob's sibling device, under the SAME user, attempts the same overclaim on
  // Bob's first device's peer. Under per-device peer ownership, the API
  // refuses sibling devices outright with 409 document_sync_peer_owned.
  const otherBobDevice = await world.newDevice(bob);
  const siblingRefused = await forgeSpanOnPeer({
    document,
    forger: otherBobDevice,
    next,
    peerId: bobPeer,
    text: "seed\nbob\nother device\n",
    user: bob,
    world,
  });
  expect(siblingRefused.writes.length).toBeGreaterThan(0);
  expect(
    siblingRefused.writes.every(
      ({ errorCode, status }) =>
        status === 409 && errorCode === "document_sync_peer_owned",
    ),
  ).toBe(true);
  siblingRefused.device.setOnline(false);

  // Only the owning device itself can submit an overclaim past its peer's
  // frontier. A third device of Bob establishes its own peer, captures a
  // pre-forge backup, and uploads a self-overclaiming update on its own peer.
  // The API stores it, and every reader's Rust pull judge voids it.
  const thirdBobDevice = await world.newDevice(bob);
  await world.editDocument(bob, document, "seed\nbob\nthird\n", thirdBobDevice);
  expect(await readText(reader, world.documentRef(document))).toBe(
    "seed\nbob\nthird\n",
  );
  const afterThirdAttribution = await readLocalAttribution(reader, localId);
  const [thirdRun] = afterThirdAttribution.spans.filter(
    (run) => run.writerUserId === bob.userId && run.peerId !== bobPeer,
  );
  if (!thirdRun) throw new Error("Expected a span of Bob's third device edit");
  const thirdPeer = thirdRun.peerId;
  const thirdNext = thirdRun.endCounter;
  const [saltRow] = thirdBobDevice.storage.sql.all(
    "SELECT peer_salt FROM documents WHERE document_id = ?",
    [document.documentId],
  );
  const rawPeerSalt = saltRow ? Reflect.get(saltRow, "peer_salt") : null;
  const savedPeerSalt = typeof rawPeerSalt === "string" ? rawPeerSalt : null;
  const preForgeBackup = await thirdBobDevice.exportBackup();

  const forged = await forgeSpanOnPeer({
    document,
    forger: thirdBobDevice,
    next: thirdNext,
    peerId: thirdPeer,
    text: "seed\nbob\nthird\noverclaim\n",
    user: bob,
    world,
  });
  expect(forged.writes.at(-1)).toEqual({ errorCode: undefined, status: 200 });
  const forgedId = forged.forgedId;

  // Bob's first device voids the overclaim; thirdBobDevice rewinds to its
  // pre-forge state on the same peer (preserving peer_salt as a raw storage
  // rollback would) and makes the operations it claimed two minutes on as a
  // valid change covering the exact counters the void update overclaimed.
  expect(await readText(reader, world.documentRef(document))).toBe(
    "seed\nbob\nthird\n",
  );
  const rewoundThird = await world.reloadDevice(bob, forged.device, false);
  await rewoundThird.restoreBackup(preForgeBackup);
  rewoundThird.storage.sql.run(
    "UPDATE documents SET peer_salt = ? WHERE document_id = ?",
    [savedPeerSalt, document.documentId],
  );
  setSystemTime(new Date(Date.now() + 2 * CLOCK_AHEAD_NOTICE_MS));
  rewoundThird.setOnline(true);
  await world.editDocument(
    bob,
    document,
    "seed\nbob\nthird\nbob again\n",
    rewoundThird,
  );
  expect(await readText(reader, world.documentRef(document))).toBe(
    "seed\nbob\nthird\nbob again\n",
  );

  const voidIds = await listEngineDocumentFinalVoidUpdateIds(
    reader.engine,
    document.documentId,
  );
  expect(voidIds).toEqual([forgedId]);

  // All local Rust attribution surfaces — ListDocumentAttribution,
  // InspectDocumentBlame, DocumentSession slice, and DocumentHistory slice —
  // exclude the voided forged update and automatically credit Bob's valid
  // update behind it.
  const attribution = await readLocalAttribution(reader, localId);
  const sessionSlice = await readSessionSliceAttribution(reader, localId);
  const historySpans = await readHistorySliceSpans(reader, localId);
  const blameRes = await reader.engine.dispatch({
    method: "inspectDocumentBlame",
    params: { localId },
  });
  if (blameRes.kind !== "documentBlame") {
    throw new Error(`Expected documentBlame, got ${blameRes.kind}`);
  }

  for (const spans of [
    attribution.spans,
    sessionSlice.spans,
    historySpans,
  ] as ReadonlyArray<ReadonlyArray<DocumentVerifiedAttributionSpan>>) {
    expect(spans.some((span) => span.updateId === forgedId)).toBe(false);
    expect(creditedWith(spans, bobPeer, 0)).toEqual([bob.userId]);
    expect(creditedWith(spans, thirdPeer, 0)).toEqual([bob.userId]);
    expect(creditedWith(spans, thirdPeer, thirdNext)).toEqual([bob.userId]);
  }
  expect(attribution.peerWriters[bobPeer]?.writerUserId).toBe(bob.userId);
  expect(attribution.peerWriters[thirdPeer]?.writerUserId).toBe(bob.userId);
  expect(sessionSlice.peerWriters[thirdPeer]?.writerUserId).toBe(bob.userId);
  expect(blameRes.result.blame.textBlame?.unattributedCharacterCount).toBe(0);
  expect(
    blameRes.result.blame.contributors.map((entry) => entry.writerUserId),
  ).toContain(bob.userId);

  // Remote access read still verifies document manifests without any
  // attribution HTTP round trip.
  const access = await runEngineReadDocumentAccess(
    reader.engine,
    document.documentId,
  );
  if (access.status !== "read") throw new Error("Expected verified document");
  const remoteInfo = buildVerifiedDocumentInfoRemoteDetails({ access });
  expect(remoteInfo.currentManifestHash.length).toBeGreaterThan(0);

  // History bounds Bob's post-void change by Bob's real upload timestamp (not
  // the voided update's two-minutes-earlier timestamp), so Bob's clock is not
  // falsely flagged as ahead.
  const history = await reader.sdk.documents.openHistory(localId);
  if (!history) throw new Error("Expected Bob's document history");
  try {
    expect(
      history.stops.filter(
        (stop) => stop.peerId === thirdPeer && stop.startCounter === thirdNext,
      ),
    ).toHaveLength(1);
    for (const stop of history.stops) {
      const [upload] = covering(
        attribution.spans,
        stop.peerId,
        stop.startCounter,
      );
      expect(upload).toBeDefined();
      if (upload && stop.committedAt !== null) {
        expect(upload.authorityKind).toBe("authored");
        expect(
          stop.committedAt - Date.parse(upload.serverCreatedAt),
        ).toBeLessThan(CLOCK_AHEAD_NOTICE_MS);
      }
      const credited = creditedWith(
        attribution.spans,
        stop.peerId,
        stop.startCounter,
      );
      expect(
        creditedWith(sessionSlice.spans, stop.peerId, stop.startCounter),
      ).toEqual(credited);
      expect(
        creditedWith(historySpans, stop.peerId, stop.startCounter),
      ).toEqual(credited);
    }
  } finally {
    history.close();
  }

  // Offline reads serve the exact same verified attribution from SQLite.
  reader.setOnline(false);
  const offlineAttribution = await readLocalAttribution(reader, localId);
  expect(offlineAttribution).toEqual(attribution);

  assertZeroAttributionHttpRequests([...alice.devices, ...bob.devices]);
  expectNoSecurityIncidents(world);
}, 240_000);
