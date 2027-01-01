import { test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import {
  createTeamGroup,
  registerOrgMembers,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

// One document in two folders shared to different principals. Either link
// grants reading, write through one link reaches every reader, a shrink on
// one link's group leaves the other link's readers alone, and an unlink
// takes that link's readers away.
test("a document linked into two folders follows each link's access", async () => {
  const world = await scenario.create();
  const [alice, bob, carol, erin] = await registerOrgMembers(world, "alice", [
    "bob",
    "carol",
    "erin",
  ]);
  const team = await world.createFolder(alice, world.root(alice), "Team space");
  const handoff = await world.createFolder(alice, world.root(alice), "Handoff");
  const document = await world.createDocument(alice, team, "v1 alice");
  const readers = await createTeamGroup(world, alice, [bob, carol], "Readers");
  await world.shareWithGroup(alice, team, readers, "read");
  await world.shareWithUser(alice, handoff, erin);
  await world.linkDocument(alice, document, handoff);
  await expectAccess(world, document);

  // Erin writes through her link; readers through the other one see it,
  // and a read-only reader's edit never lands.
  await world.editDocument(erin, document, "v2 erin through the handoff");
  await world.editDocument(bob, document, "bob without write access");
  await expectAccess(world, document);

  await world.removeFromGroup(alice, readers, bob);
  await world.editDocument(alice, document, "v3 alice after bob left");
  await world.newDevice(erin);
  await world.newDevice(bob);
  await expectAccess(world, document);

  await world.unlinkDocument(alice, document, handoff);
  await world.editDocument(alice, document, "v4 alice after the unlink");
  await world.newDevice(erin);
  await expectAccess(world, document);
  expectNoSecurityIncidents(world);
}, 300_000);
