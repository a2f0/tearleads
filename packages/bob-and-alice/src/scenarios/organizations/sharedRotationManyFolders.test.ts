import { afterEach, expect, test } from "bun:test";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
  renewMemberKey,
} from "../../harness/groupKeyEpochs";
import {
  letADayPassSinceKeyLooks,
  openGroupsWithFolders,
  recordSharedRotationRuns,
} from "../../harness/sharedRotationRuns";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

/** The page gives up on a workflow after this time. */
const WORKFLOW_TIMEOUT_MS = 30_000;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/**
 * After each answer, the engine repeats a run from its first step. A run that
 * rotated several groups would prepare the folders of the earlier ones again for
 * every request of the later ones.
 */
test("each run rotates one group, however many are outdated", async () => {
  world = await World.create({ fastKeyRotation: true });
  const alice = await world.register("alice", { persistent: true });
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const teams = await openGroupsWithFolders(world, alice, bob, [20, 1, 1]);
  const [admin] = alice.devices;
  if (!admin) throw new Error("alice has no device");
  const [, membersId] = await loadBuiltinGroupIds(admin);

  await renewMemberKey(world, bob, [alice]);
  const runs = recordSharedRotationRuns(admin);
  letADayPassSinceKeyLooks(admin);
  admin.setOnline(true);
  const outdated = [...teams.map(({ id }) => id), membersId];
  await until(
    () => runs.flatMap((run) => run.rotatedGroupIds).length >= outdated.length,
    "alice's install to rotate every group",
    240_000,
  );
  await admin.idle();
  console.log(
    runs.map((run) => `rotation run: ${JSON.stringify(run)}`).join("\n"),
  );

  const rotated = runs.flatMap((run) => run.rotatedGroupIds);
  expect([...rotated].sort()).toEqual([...outdated].sort());
  for (const run of runs) {
    expect(run.rotatedGroupIds.length).toBeLessThanOrEqual(1);
    expect(run.milliseconds).toBeLessThan(WORKFLOW_TIMEOUT_MS);
  }
  // Every run but the last says that something is left.
  expect(runs.slice(0, -1).map((run) => run.status)).toEqual(
    runs.slice(0, -1).map(() => "continue"),
  );
  for (const groupId of outdated)
    expect(await readMemberKeyEpoch(admin, groupId, bob.userId)).toBe(2);
  expectNoSecurityIncidents(world);
}, 600_000);
