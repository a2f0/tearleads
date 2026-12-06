import { afterEach, expect, test } from "bun:test";
import { readText } from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Gap (#3625) discovered by seeded chaos run (seed=2026): after revoking a user
// rotates a folder's KEK, an unedited document in that folder reports
// `contentKeyBundleStale: true`. Linking (or moving) it before an edit heals
// the bundle fails inside `linkSet` and records a false `invalid_shape
// document.link` security incident against an honest API.
test("gap (#3625): linking a document in a revoke-rotated folder records a false invalid_shape incident", async () => {
  world = await World.create();
  const { alice, bob, folder, document, aliceDevice } =
    await sharedFolder(world);
  const aux = await world.createFolder(alice, world.root(alice), "Aux");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  await world.shareWithUser(alice, aux, carol);

  await world.revoke(alice, folder, bob);
  await world.linkDocument(alice, document, aux);

  expect(incidentCodes(aliceDevice)).toContain("invalid_shape document.link");
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");
  // Because the link failed on the stale content-key bundle, Carol cannot
  // discover the document in `Aux` even though Alice linked it.
  expect(await readText(carolDevice, world.documentRef(document))).toBeNull();
}, 120_000);
