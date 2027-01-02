import { afterEach, expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import { currentTotpCode } from "../../harness/totp";
import { until } from "../../harness/until";
import {
  heldSummary,
  type SharedDocument,
  type User,
  World,
} from "../../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const isOrganizationPolicyRead = (path: string) =>
  path.startsWith("/principals/organization/");

function policyReads(device: Device): number {
  return device.transport.history.filter(({ path }) =>
    isOrganizationPolicyRead(path),
  ).length;
}

async function goOnline(device: Device) {
  const handle = await device.openDeviceFirst();
  device.sdk.events.setConnected(true);
  handle.view.updateRuntime(device.sdk.containerContents.workflowRuntime());
}

/** Bob has a note of his own, and Alice shares a folder with a note with him. */
async function shareTeamFolder(current: World) {
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  const own = await current.createDocument(bob, current.root(bob), "bob's own");
  await current.addToOrganization(alice, bob);
  const team = await current.createFolder(alice, current.root(alice), "Team");
  const inTeam = await current.createDocument(alice, team, "v1 team");
  await current.shareWithUser(alice, team, bob);
  return { alice, bob, inTeam, own, team };
}

/** What the device shows of a note without asking the server for it. */
async function shownText(device: Device, document: SharedDocument) {
  const held = await heldSummary(device, document).catch(() => null);
  if (!held) return null;
  const store = device.sdk.documents.open(
    { documentId: document.documentId, localId: held.id },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  await store.ensureInitialized();
  return store.getSnapshot().text;
}

// The policy says who founded the organization. A server that cannot answer for
// it is no reason to refuse a folder, to lose one, or to report anything. The app
// keeps running and nobody opens anything.
async function appearsAfterFailedPolicyReads(
  current: World,
  user: User,
  document: SharedDocument,
  text: string,
  status: number,
): Promise<Device> {
  let failing = true;
  const [fresh] = await current.newPreparedDevice(user, ({ transport }) =>
    transport.overrideResponses(
      ({ path }) => isOrganizationPolicyRead(path),
      () => (failing ? new Response("Unavailable", { status }) : null),
    ),
  );
  await goOnline(fresh);
  await until(() => policyReads(fresh) > 0, `a policy read with ${status}`);
  expect(await shownText(fresh, document)).toBeNull();
  expect(fresh.incidents).toEqual([]);

  failing = false;
  await until(
    async () => (await shownText(fresh, document)) === text,
    `the folder to appear by itself after ${status}`,
    60_000,
  );
  return fresh;
}

// A device takes a root folder that is new to it only if the founder of its
// organization made it. That must never cost an honest user a folder. Everyone
// here also has an organization of their own: the API shares a folder only with
// members, so nobody reads one from outside.
test("a fresh install takes every folder of its own and of a joined organization", async () => {
  world = await World.create({ fastLaneBackoff: true });
  const { alice, bob, inTeam, own, team } = await shareTeamFolder(world);
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  const plans = await world.createFolder(alice, team, "Plans");
  const inPlans = await world.createDocument(alice, plans, "v1 plans");
  // Carol sees only the folder below.
  await world.shareWithUser(alice, plans, carol);

  for (const user of [alice, bob, carol]) await world.newDevice(user);
  for (const document of [own, inTeam, inPlans]) {
    await expectAccess(world, document);
  }

  // A fresh install writes into folders that it has seen only just now.
  const fresh = await world.newDevice(bob);
  await world.editDocument(bob, inPlans, "v2 plans", fresh);
  const note = fresh.sdk.documents.open({
    containerId: team.id,
    localId: crypto.randomUUID(),
  });
  await note.setText("new in team");
  await fresh.idle();
  expect(note.getSnapshot().documentId).toBeTruthy();

  // New keys and fewer readers change nothing about who made the root.
  await world.revoke(alice, team, bob);
  await world.shareWithUser(alice, team, bob);
  await world.newDevice(bob);
  await expectAccess(world, inPlans);
  await expectAccess(world, inTeam);

  let latest = "v1 team";
  for (const status of [403, 503]) {
    const device = await appearsAfterFailedPolicyReads(
      world,
      bob,
      inTeam,
      latest,
      status,
    );
    latest = `written after ${status}`;
    await world.editDocument(bob, inTeam, latest, device);
  }
  await expectAccess(world, inTeam);
  expectNoSecurityIncidents(world);
}, 300_000);

/** What the device tells its user to do about sync, if anything. */
async function notice(device: Device) {
  const answer = await device.engine.dispatch({ method: "syncStatus" });
  return answer.kind === "syncStatus" ? answer.status.primaryAttention : null;
}

// The server lists Alice's folder to Bob's new device, but hands out the policies
// that the folder needs only to a session with two factors.
test("a folder of an organization that wants two factors appears once they are on", async () => {
  world = await World.create({ fastLaneBackoff: true });
  const { alice, bob, inTeam, own } = await shareTeamFolder(world);
  await alice.devices[0]?.sdk.organizations.setRosterTwoFactorRequired(
    bob.userId,
    true,
  );

  const fresh = await world.newDevice(bob);
  await goOnline(fresh);
  await until(
    async () => (await notice(fresh)) === "two_factor_required",
    "Bob to be told that he needs two factors",
  );
  // His own folder needs no policy.
  await until(
    async () => (await shownText(fresh, own)) === "bob's own",
    "his own note",
  );
  expect(await shownText(fresh, inTeam)).toBeNull();
  expect(fresh.incidents).toEqual([]);

  const setup = await fresh.sdk.twoFactor.beginSetup();
  await fresh.sdk.twoFactor.enable(currentTotpCode(setup.secret), {
    rememberDevice: true,
  });
  await until(
    async () => (await shownText(fresh, inTeam)) === "v1 team",
    "the folder to appear by itself after the new sign-in",
    90_000,
  );
  expectNoSecurityIncidents(world);
}, 300_000);
