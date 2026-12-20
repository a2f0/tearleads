import { afterEach, expect, test } from "bun:test";
import { createOrganizationViaEngine } from "@tearleads/client-sdk/engine-workflows";
import {
  compareCanonicalStrings,
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
  deriveOrganizationTrashSystemSlot,
} from "@tearleads/crypto";
import type { Device } from "../harness/device";
import { expectNoSecurityIncidents } from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

const options = { organizationProfileName: "Book club" };

function isCreate({ method, path }: ObservedRequest): boolean {
  return method === "POST" && path === "/organizations";
}

function requestOrganizationId(body: unknown): string {
  if (
    typeof body !== "object" ||
    body === null ||
    !("organizationId" in body) ||
    typeof body.organizationId !== "string" ||
    body.organizationId.length === 0
  ) {
    throw new Error("Expected POST /organizations body with organizationId");
  }
  return body.organizationId;
}

async function serverOrganizationIds(device: Device): Promise<string[]> {
  const response = await fetch(
    `${device.transport.origin}/organization-memberships`,
    { headers: { authorization: `Bearer ${device.sdk.session.authToken}` } },
  );
  if (response.status !== 200) throw new Error(`answered ${response.status}`);
  const body = (await response.json()) as {
    readonly memberships: ReadonlyArray<{ readonly organizationId: string }>;
  };
  return body.memberships.map(({ organizationId }) => organizationId);
}

interface ObservedOrganizationSummary {
  readonly name: string | null;
  readonly rootContainerId: string | null;
}

interface ObservedSystemFolder {
  readonly displayName: string | null;
  readonly systemSlot: string;
}

async function waitForOrganizationWithNameAndSystemFolders(
  device: Device,
  organizationId: string,
  expectedName: string,
  expectedSystemFolders: ReadonlyArray<{
    readonly displayName: string;
    readonly systemSlot: string;
  }>,
): Promise<{
  readonly observedFolders: ObservedSystemFolder[];
  readonly observedSummary: ObservedOrganizationSummary | null;
}> {
  const tree = await device.tree();
  let observedSummary: ObservedOrganizationSummary | null = null;
  let observedFolders: ObservedSystemFolder[] = [];

  await until(async () => {
    await tree.refreshRootLane({
      confirmRootChildListing: true,
      includeActiveRootChildLane: true,
    });
    await device.idle();
    const orgs = await device.sdk.organizations.listLocalOrganizations();
    const org = orgs.find((entry) => entry.organizationId === organizationId);
    const containersRes = await device.engine.dispatch({
      method: "listContainers",
    });
    const containers =
      containersRes.kind === "containers"
        ? containersRes.containers.filter(
            (container) => container.organizationId === organizationId,
          )
        : [];
    observedFolders = containers
      .filter(
        (
          container,
        ): container is typeof container & { readonly systemSlot: string } =>
          typeof container.systemSlot === "string",
      )
      .map((container) => ({
        displayName: container.displayName ?? null,
        systemSlot: container.systemSlot,
      }))
      .sort((a, b) => compareCanonicalStrings(a.systemSlot, b.systemSlot));
    observedSummary = org
      ? { name: org.name, rootContainerId: org.rootContainerId }
      : null;
    return (
      org?.name === expectedName &&
      org.rootContainerId !== null &&
      expectedSystemFolders.every((expected) =>
        observedFolders.some(
          (folder) =>
            folder.systemSlot === expected.systemSlot &&
            folder.displayName === expected.displayName,
        ),
      )
    );
  }, `${device.label} abandoned org ${organizationId} name and system folders`);

  return { observedFolders, observedSummary };
}

// The app closes while `POST /organizations` is in flight. Creating the
// organization again with the same name must continue with the first try, not
// make a second one; a deliberate second creation afterwards makes a new org.
for (const [reached, phase] of [
  ["the server created it", "after-response"],
  ["the server never heard of it", "before-request"],
] as const) {
  test(`closing the app during a creation makes one organization when ${reached}`, async () => {
    world = await World.create();
    const alice = await world.register("alice");
    const device = await world.restartDevice(alice);
    const before = await serverOrganizationIds(device);
    const open = device.transport.hold(phase, isCreate);
    void device.sdk.session.createOrganization(options).catch(() => null);
    const first = await open.wait();
    const restarted = await world.restartDevice(alice, device);
    open.drop();
    expect((await serverOrganizationIds(restarted)).length).toBe(
      before.length + (phase === "after-response" ? 1 : 0),
    );

    const created = await restarted.sdk.session.createOrganization(options);
    const after = await serverOrganizationIds(restarted);
    expect(after.length).toBe(before.length + 1);
    expect(after).toContain(created?.organizationId ?? "none");
    const creates = restarted.transport.history.filter(isCreate);
    expect(creates).toHaveLength(2);
    expect(creates[1]?.body).toEqual(first.body);

    // A deliberate second one afterwards is a new organization.
    const next = await restarted.sdk.session.createOrganization(options);
    expect(next?.organizationId).not.toBe(created?.organizationId);
    expect((await serverOrganizationIds(restarted)).length).toBe(
      before.length + 2,
    );
    expectNoSecurityIncidents(world);
  }, 180_000);
}

// Condition 4: once an interrupted creation's organization appears locally via
// membership listing or read-model sync, a later deliberate creation with the
// same name must mint a new organization instead of reusing the old attempt.
test("once an interrupted creation shows up via memberships or read model, a later deliberate creation with the same name makes a new organization", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const device = await world.restartDevice(alice);
  const before = await serverOrganizationIds(device);

  // 1) Cleared when organization memberships listing reports the org.
  const openListing = device.transport.hold("after-response", isCreate);
  void device.sdk.session.createOrganization(options).catch(() => null);
  const firstListing = await openListing.wait();
  const firstOrgId = requestOrganizationId(firstListing.body);
  const afterListingRestart = await world.restartDevice(alice, device);
  openListing.drop();

  const memberships =
    await afterListingRestart.sdk.organizations.memberships.refresh();
  expect(
    memberships?.some((entry) => entry.organizationId === firstOrgId),
  ).toBe(true);

  const deliberateAfterListing =
    await afterListingRestart.sdk.session.createOrganization(options);
  expect(deliberateAfterListing?.organizationId).toBeTruthy();
  expect(deliberateAfterListing?.organizationId).not.toBe(firstOrgId);
  expect((await serverOrganizationIds(afterListingRestart)).length).toBe(
    before.length + 2,
  );

  // 2) Cleared when the organization's read model is applied locally.
  const readModelOptions = { organizationProfileName: "Reading circle" };
  const openReadModel = afterListingRestart.transport.hold(
    "after-response",
    isCreate,
  );
  void afterListingRestart.sdk.session
    .createOrganization(readModelOptions)
    .catch(() => null);
  const firstReadModel = await openReadModel.wait();
  const secondOrgId = requestOrganizationId(firstReadModel.body);
  const afterReadModelRestart = await world.restartDevice(
    alice,
    afterListingRestart,
  );
  openReadModel.drop();

  afterReadModelRestart.enterOrganization(secondOrgId);
  const directory =
    await afterReadModelRestart.sdk.organizations.loadDirectoryAndGroups();
  expect(directory?.directory.organizationId).toBe(secondOrgId);

  const deliberateAfterReadModel =
    await afterReadModelRestart.sdk.session.createOrganization(
      readModelOptions,
    );
  expect(deliberateAfterReadModel?.organizationId).toBeTruthy();
  expect(deliberateAfterReadModel?.organizationId).not.toBe(secondOrgId);
  expect((await serverOrganizationIds(afterReadModelRestart)).length).toBe(
    before.length + 4,
  );
  expectNoSecurityIncidents(world);
}, 180_000);

// Condition 5: if nobody retries createOrganization after an interrupted
// commit, verify the organization has its name and its system folders on both
// another device of the same user and on the authoring device after restart.
test("an abandoned committed organization still exposes its name and system folders on another device and after restart", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const device = await world.restartDevice(alice);
  const other = await world.restartDevice(alice, await world.newDevice(alice));

  const open = device.transport.hold("after-response", isCreate);
  void createOrganizationViaEngine(
    device.engine,
    device.sdk,
    device.apiOrigin,
    {
      organizationProfileName: "Abandoned club",
    },
  ).catch(() => null);
  const first = await open.wait();
  const abandonedOrgId = requestOrganizationId(first.body);
  const restarted = await world.restartDevice(alice, device);
  open.drop();

  const expectedFolders = [
    {
      displayName: "Organization Metadata",
      systemSlot: await deriveOrganizationMetadataContainerSystemSlot({
        organizationId: abandonedOrgId,
      }),
    },
    {
      displayName: "Roster Profiles",
      systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
        organizationId: abandonedOrgId,
      }),
    },
    {
      displayName: "Trash",
      systemSlot: deriveOrganizationTrashSystemSlot(abandonedOrgId),
    },
  ].sort((a, b) => compareCanonicalStrings(a.systemSlot, b.systemSlot));

  for (const observer of [other, restarted]) {
    const { observedFolders, observedSummary } =
      await waitForOrganizationWithNameAndSystemFolders(
        observer,
        abandonedOrgId,
        "Abandoned club",
        expectedFolders,
      );
    expect(observedSummary?.name).toBe("Abandoned club");
    expect(observedSummary?.rootContainerId).toBeTruthy();
    expect(observedFolders).toEqual(expectedFolders);
  }
  expectNoSecurityIncidents(world);
}, 180_000);
