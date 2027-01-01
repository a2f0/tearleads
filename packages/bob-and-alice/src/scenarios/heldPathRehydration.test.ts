import { expect, test } from "bun:test";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../harness/expectations";
import { trace } from "../harness/trace";
import {
  createNestedFolders3,
  createTeamGroup,
  epochsOf,
  registerOrgMembers,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

// root -> a -> b -> c. Every device reads both documents, then `a` rotates
// three times, under a revoke, a group shrink, and a second revoke, while no
// writer touches the tree. Each writer then writes from the path it held
// before the first rotation: the API refuses the stale path, and the device
// refetches, repairs what it may, and commits without anyone else's help.
test("writers holding a path from before several rotations rehydrate and write", async () => {
  const world = await scenario.create();
  const [alice, bob, carol, dave, erin, frank] = await registerOrgMembers(
    world,
    "alice",
    ["bob", "carol", "dave", "erin", "frank"],
  );
  const [a, b, c] = await createNestedFolders3(world, alice);
  const upper = await world.createDocument(alice, b, "upper v1");
  const lower = await world.createDocument(alice, c, "lower v1");
  const team = await createTeamGroup(world, alice, [bob, carol]);
  await world.shareWithGroup(alice, a, team, "write");
  await world.shareWithUser(alice, c, dave);
  await world.shareWithUser(alice, a, erin);
  await world.shareWithUser(alice, a, frank);
  await expectAccess(world, upper);
  await expectAccess(world, lower);

  const path = [a, b, c];
  const before = await epochsOf(world, alice, path);
  await world.revoke(alice, a, erin);
  await world.removeFromGroup(alice, team, carol);
  await world.revoke(alice, a, frank);
  const afterRotations = await epochsOf(world, alice, path);
  trace(`a b c epochs ${before} -> ${afterRotations}`);
  // `a` and `b` rotate with each change; `c` waits for its grantee.
  expect(afterRotations).toEqual(
    before.map((epoch, level) => (level < 2 ? epoch + 3 : epoch)),
  );

  await world.editDocument(dave, lower, "lower v2 dave");
  await world.editDocument(bob, upper, "upper v2 bob");
  await world.editDocument(bob, lower, "lower v3 bob");
  await world.editDocument(carol, upper, "carol after leaving the team");
  await world.editDocument(erin, lower, "erin after her revoke");
  expect(await epochsOf(world, alice, path)).toEqual(
    afterRotations.map((epoch, level) => (level < 2 ? epoch : epoch + 1)),
  );
  for (const user of [alice, carol, dave, erin, frank]) {
    await world.newDevice(user);
  }
  await expectAccess(world, upper);
  await expectAccess(world, lower);
  expectNoSecurityIncidents(world);
}, 300_000);
