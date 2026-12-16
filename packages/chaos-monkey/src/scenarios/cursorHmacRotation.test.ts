import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "@tearleads/bob-and-alice/harness/expectations";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";
import {
  manifestVerificationMac,
  newestManifestMarker,
  rotateDiscoveryCursorKey,
  rotateDocumentSyncCursorHmacKey,
} from "../harness/serverFaults";
import { refusalCodes, sharedFolder } from "../harness/sharedFolder";
import {
  field,
  isBatchPullPath,
  isObjectRecord,
} from "../harness/splitViewProxy";

let world: World | null = null;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  world?.dispose();
  world = null;
});

// Rotating `DOCUMENT_SYNC_CURSOR_HMAC_KEY` invalidates every in-flight
// document sync pull continuation cursor (`409 document_sync_state_stale`).
// A device forced to paginate one update at a time receives page 1 under the
// old key, sees the key rotate before page 2, gets `document_sync_state_stale`,
// drops the stale continuation, restarts the pull under the new key, and
// converges on every edit without a restart or security incident.
test("rotating the document sync cursor HMAC key mid-pull recovers without a restart", async () => {
  world = await World.create();
  const { alice, bob, document } = await sharedFolder(world);
  const ref = world.documentRef(document);
  await world.editDocument(alice, document, "seed\nstep 2\n");
  await world.editDocument(alice, document, "seed\nstep 2\nstep 3\n");
  await world.editDocument(alice, document, "seed\nstep 2\nstep 3\nstep 4\n");

  const fresh = await world.newDevice(bob);
  let rotated = false;
  let syncCalls = 0;
  // Force single-update pages so the pull must carry a signed `nextCursor`
  // across requests, then rotate the HMAC secret right after page 1 returns.
  fresh.transport.rewriteRequests(
    ({ method, path }) =>
      method === "POST" && path === `/documents/${document.documentId}/sync`,
    (body) => {
      syncCalls += 1;
      if (typeof body !== "object" || body === null) return body;
      return { ...body, maxPageUpdates: 1 };
    },
  );
  fresh.transport.rewriteRequests(isBatchPullPath, (body) => {
    if (!isObjectRecord(body)) return body;
    const items = field(body, "items");
    if (!Array.isArray(items)) return body;
    let matched = false;
    const nextItems = items.map((item) => {
      if (
        isObjectRecord(item) &&
        field(item, "documentId") === document.documentId
      ) {
        matched = true;
        return { ...item, maxPageUpdates: 1 };
      }
      return item;
    });
    if (!matched) return body;
    syncCalls += 1;
    return { ...body, items: nextItems };
  });
  fresh.transport.rewriteResponses(
    ({ method, path }) =>
      method === "POST" && path === `/documents/${document.documentId}/sync`,
    (body) => {
      if (!rotated && field(field(body, "pullPage"), "hasMore") === true) {
        rotated = true;
        cleanups.push(rotateDocumentSyncCursorHmacKey());
      }
      return body;
    },
  );
  fresh.transport.rewriteResponses(isBatchPullPath, (body) => {
    if (rotated || !isObjectRecord(body)) return body;
    const items = field(body, "items");
    if (!Array.isArray(items)) return body;
    for (const item of items) {
      if (field(item, "documentId") !== document.documentId) continue;
      if (field(field(field(item, "sync"), "pullPage"), "hasMore") === true) {
        rotated = true;
        cleanups.push(rotateDocumentSyncCursorHmacKey());
        break;
      }
    }
    return body;
  });

  // A single pull hits `409 document_sync_state_stale` on page 2 after
  // rotation, drops the stale cursor, restarts pagination under the new key,
  // and drains every remaining single-update page without a restart.
  expect(await readText(fresh, ref)).toBe("seed\nstep 2\nstep 3\nstep 4\n");
  expect(rotated).toBe(true);
  expect(syncCalls).toBeGreaterThanOrEqual(5);
  expect(refusalCodes(fresh)).toContain("document_sync_state_stale");
  await world.editDocument(
    bob,
    document,
    "seed\nstep 2\nstep 3\nstep 4\nbob after rotation\n",
    fresh,
  );
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 180_000);

// Rotating `DOCUMENT_SYNC_CURSOR_HMAC_KEY` also retires every stored
// `access_manifests.verification_mac` marker in Postgres: the API falls back
// to full stored-history verification and re-stamps markers under the new key
// transparently, so existing and fresh devices keep reading and writing.
test("rotating the cursor HMAC key re-verifies stored manifest markers transparently", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  const before = await newestManifestMarker(folder.id);
  expect(before.verificationMac).not.toBeNull();
  cleanups.push(rotateDocumentSyncCursorHmacKey());

  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, folder, carol);
  await world.editDocument(alice, document, "seed\nafter marker rotation\n");

  expect(await readText(bobDevice, ref)).toBe("seed\nafter marker rotation\n");
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");
  expect(await readText(carolDevice, ref)).toBe(
    "seed\nafter marker rotation\n",
  );
  const freshBob = await world.newDevice(bob);
  expect(await readText(freshBob, ref)).toBe("seed\nafter marker rotation\n");
  // The manifest stored before rotation was re-verified under the new key and
  // re-stamped in `access_manifests.verification_mac`.
  const restampedMac = await manifestVerificationMac(before.manifestHash);
  expect(restampedMac).not.toBeNull();
  expect(restampedMac).not.toBe(before.verificationMac);
  await world.editDocument(
    carol,
    document,
    "seed\nafter marker rotation\ncarol\n",
    carolDevice,
  );
  expect(await readText(aliceDevice, ref)).toBe(
    "seed\nafter marker rotation\ncarol\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);

// Rotating `drizzle.discovery_cursor_key` right after a point-in-time database
// restore invalidates every existing reader's discovery watermark past the
// rewound publication counter, causing the API to replay discovery from the
// start so existing readers list newly created documents without a restart or
// fresh install (resolving the discovery-rewind gap in `restoreDiscovery`).
test("rotating drizzle.discovery_cursor_key after a restore recovers existing readers from discovery rewind", async () => {
  world = await World.create();
  const { alice, folder, bobDevice } = await sharedFolder(world);
  const backup = await snapshotDatabase();
  for (const text of ["lost 1\n", "lost 2\n", "lost 3\n"]) {
    const lost = await world.createDocument(alice, folder, text);
    expect(await readText(bobDevice, world.documentRef(lost))).toBe(text);
  }
  await restoreDatabase(backup);
  cleanups.push(await rotateDiscoveryCursorKey());

  const visible = await world.createDocument(
    alice,
    folder,
    "after restore and key rotation\n",
  );
  expect(await readText(bobDevice, world.documentRef(visible))).toBe(
    "after restore and key rotation\n",
  );
  expectNoSecurityIncidents(world);
}, 180_000);
