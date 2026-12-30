import { afterEach, expect, test } from "bun:test";
import { readFolderName } from "../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { until } from "../harness/until";
import { primary, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Nested shares `Plans -> Inside -> Deeper` revoked, then re-shared in either
// order. Re-sharing Deeper first leaves Inside temporarily returning HTTP 403
// when Carol reads it; once Inside is re-shared second, restoring Inside must
// wake backed-off doc/blob lanes immediately and unretained document sync must
// refresh its snapshot before returning.
for (const order of ["inside-then-deeper", "deeper-then-inside"] as const) {
  test(`re-sharing nested folders (${order}) restores Carol's read access to Inside`, async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const bob = await world.register("bob");
    const carol = await world.register("carol");
    const plans = await world.createFolder(alice, world.root(alice), "Plans");
    const inside = await world.createFolder(alice, plans, "Inside");
    const deeper = await world.createFolder(alice, inside, "Deeper");
    const document = await world.createDocument(alice, plans, "in Plans");
    const note = await world.createDocument(alice, inside, "in Inside");
    const lowest = await world.createDocument(alice, deeper, "in Deeper");
    const phone = await world.newDevice(alice);
    for (const { id } of [plans, inside, deeper]) await phone.holdFolder(id);

    await world.addToOrganization(alice, bob);
    await world.shareWithUser(alice, plans, bob);
    await world.addToOrganization(alice, carol, phone);
    await world.shareWithUser(alice, inside, carol, phone);
    await world.shareWithUser(alice, deeper, carol, phone);

    await world.revoke(alice, deeper, carol);
    await world.revoke(alice, inside, carol);
    await world.revoke(alice, plans, bob);

    for (const written of [document, note, lowest]) {
      await world.editDocument(alice, written, "written without Bob");
    }

    const carolDev = primary(carol);
    if (order === "inside-then-deeper") {
      await world.shareWithUser(alice, inside, carol);
      await expectAccess(world, lowest);
      await expectAccess(world, note);
      await world.shareWithUser(alice, deeper, carol);
    } else {
      await world.shareWithUser(alice, deeper, carol);
      await expectAccess(world, lowest);
      // Carol still lacks access to Inside here, putting doc/blob lanes for
      // `note` into HTTP 403 backoff before Inside is re-shared.
      await expectAccess(world, note);
      await world.shareWithUser(alice, inside, carol);
    }

    // Background sync after restoring Inside must clear 403 backoff and pull
    // the gap edit into SQLite without waiting for backoff timers to expire.
    await carolDev.idle();
    const noteRow = (await carolDev.sdk.documents.list())?.rows.find(
      (row) => row.documentId === note.documentId,
    );
    expect(noteRow?.title).toBe("written without Bob");
    const status = await carolDev.engine.dispatch({ method: "syncStatus" });
    if (status.kind !== "syncStatus") throw new Error("no sync status");
    // A folder re-shared before Carol's next listing never looked gone, so its
    // name read waits out any 403 backoff from the revoke gap (see #4384). In
    // `deeper-then-inside`, Carol syncs while Inside is revoked so restoring
    // Inside clears `meta:inside` immediately; in `inside-then-deeper`, Inside
    // may be re-shared before a listing runs.
    const mayWaitMeta = (lane: string, message: string) =>
      message.startsWith("HTTP 403") &&
      (lane.startsWith(`meta:${deeper.id}:`) ||
        (order === "inside-then-deeper" &&
          lane.startsWith(`meta:${inside.id}:`)));
    const failed = Object.entries(status.status.lastLaneErrors ?? {}).filter(
      ([lane, message]) => !mayWaitMeta(lane, message),
    );
    expect(failed).toEqual([]);

    await expectAccess(world, note);
    await expectAccess(world, lowest);
    if (order === "deeper-then-inside") {
      expect(await readFolderName(carolDev, inside.id)).toBe("Inside");
    } else {
      await until(
        async () => (await readFolderName(carolDev, inside.id)) === "Inside",
        "the name of Inside",
        75_000,
      );
    }
    await until(
      async () => (await readFolderName(carolDev, deeper.id)) === "Deeper",
      "the name of Deeper",
      75_000,
    );

    // Carol can also write in Inside after bottom-up restoration.
    await world.editDocument(carol, note, `carol edit (${order})`);
    await expectAccess(world, note);
    expectNoSecurityIncidents(world);
  }, 240_000);
}
