import { afterEach, expect, test } from "bun:test";
import { readDocument } from "./documentReads";
import { expectAccess } from "./expectations";
import { reportOldText } from "./oldTextReport";
import { primary, World } from "./world";

let world: World | undefined;
afterEach(async () => {
  await world?.dispose();
  world = undefined;
});

test("a device that shows an old text says how the right one can be had", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const folder = await world.createFolder(alice, world.root(alice), "plans");
  const note = await world.createDocument(alice, folder, "draft 1");
  await expectAccess(world, note);

  // Nobody sent this text, so no pull can bring it.
  world.model.edit(note.documentId, alice.userId, "draft 2");
  const missing = expectAccess(world, note);
  await expect(missing).rejects.toThrow(
    /alice: shows "draft 1" instead of "draft 2"[\s\S]*missing after one more pull/,
  );

  const device = primary(alice);
  const report = {
    device,
    document: note,
    readAt: performance.now(),
    text: "draft 0",
    world,
  };
  const store = await readDocument(device, world.documentRef(note));
  if (!store) throw device.failure("cannot open the document");
  let reads = 0;
  const latePage = {
    getSnapshot: () => ({
      ...store.getSnapshot(),
      text: ++reads > 3 ? "draft 1" : "draft 0",
    }),
  };
  expect(
    await reportOldText({ ...report, expected: "draft 1", store: latePage }),
  ).toContain("The right text appeared by itself");
  expect(
    await reportOldText({ ...report, expected: "draft 1", store: null }),
  ).toContain("The right text took one more pull.");

  // A pull that fails does not lose the rest of the report.
  await device.engine.close();
  const failed = await reportOldText({
    ...report,
    expected: "draft 1",
    store: null,
  });
  expect(failed).toContain("One more pull failed");
  expect(failed).toContain("requests of all devices");
});
