import { afterEach, expect, spyOn, test } from "bun:test";
import { openAsHeld, readPreparedDocument } from "./documentReads";
import { World } from "./world";
import { primary, requireWriteReachedApi } from "./worldHelpers";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

test("a change that asks about a move is sent once its user agrees", async () => {
  const created = await World.create({ agreesToMoves: true });
  world = created;
  const alice = await created.register("alice");
  const [bob, carol] = [
    await created.register("bob"),
    await created.register("carol"),
  ];
  for (const user of [bob, carol]) await created.addToOrganization(alice, user);
  const root = created.root(alice);
  const shared = await created.createFolder(alice, root, "Shared");
  const other = await created.createFolder(alice, root, "Other");
  await created.shareWithUser(alice, shared, bob);
  await created.shareWithUser(alice, other, carol);
  const note = await created.createDocument(alice, shared, "note\n");
  const device = primary(bob);
  await readPreparedDocument(device, created.documentRef(note));

  device.setOnline(false);
  const store = await openAsHeld(device, note);
  await store.setText("note\nfrom bob\n");
  await created.moveFolder(alice, shared, other);
  device.setOnline(true);
  await device.idle();

  const sent = (owner: Pick<World, "model" | "options">) =>
    requireWriteReachedApi(owner, device, note.documentId, "edit");
  const { model } = created;
  await expect(sent({ model, options: {} })).rejects.toThrow(
    "edit did not reach the API",
  );
  const moved = spyOn(model, "hasMoved").mockReturnValue(false);
  await expect(sent(created)).rejects.toThrow("a move that never was");
  moved.mockRestore();
  await sent(created);
}, 60_000);
