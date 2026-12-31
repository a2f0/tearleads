import { afterEach, expect, test } from "bun:test";
import { createOrganizationViaEngine } from "@tearleads/client-sdk/engine-workflows";
import {
  compareCanonicalStrings,
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
  deriveOrganizationTrashSystemSlot,
} from "@tearleads/crypto";
import type { Device } from "../../harness/device";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import type { ObservedRequest } from "../../harness/transport";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

keepPersistentDeviceBacking(
  "restarts devices across interrupted organization-creation retries",
);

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

async function startAliceWorld() {
  const created = await World.create();
  world = created;
  const alice = await created.register("alice");
  const device = await created.restartDevice(alice);
  return { alice, device, world: created };
}

async function interruptCreateAndRestart(
  activeWorld: World,
  alice: Awaited<ReturnType<World["register"]>>,
  device: Device,
  phase: "after-response" | "before-request",
  startCreate: () => Promise<unknown>,
) {
  const open = device.transport.hold(phase, isCreate);
  void startCreate().catch(() => null);
  const first = await open.wait();
  const restarted = await activeWorld.restartDevice(alice, device);
  open.drop();
  return {
    first,
    organizationId: requestOrganizationId(first.body),
    restarted,
  };
}

async function expectDeliberateCreateMakesNewOrg(
  device: Device,
  createOptions: { readonly organizationProfileName: string },
  previousOrgId: string,
  expectedTotalCount: number,
): Promise<void> {
  const created = await device.sdk.session.createOrganization(createOptions);
  expect(created?.organizationId).toBeTruthy();
  expect(created?.organizationId).not.toBe(previousOrgId);
  expect((await serverOrganizationIds(device)).length).toBe(expectedTotalCount);
}

// The app closes while `POST /organizations` is in flight. Creating the
// organization again with the same name must continue with the first try, not
// make a second one; a deliberate second creation afterwards makes a new org.
for (const [reached, phase] of [
  ["the server created it", "after-response"],
  ["the server never heard of it", "before-request"],
] as const) {
  test(`closing the app during a creation makes one organization when ${reached}`, async () => {
    const { alice, device, world: activeWorld } = await startAliceWorld();
    const before = await serverOrganizationIds(device);
    const { first, restarted } = await interruptCreateAndRestart(
      activeWorld,
      alice,
      device,
      phase,
      () => device.sdk.session.createOrganization(options),
    );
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
    await expectDeliberateCreateMakesNewOrg(
      restarted,
      options,
      created?.organizationId ?? "",
      before.length + 2,
    );
    expectNoSecurityIncidents(activeWorld);
  }, 180_000);
}

// Condition 4: once an interrupted creation's organization appears locally via
// membership listing or read-model sync, a later deliberate creation with the
// same name must mint a new organization instead of reusing the old attempt.
test("once an interrupted creation shows up via memberships or read model, a later deliberate creation with the same name makes a new organization", async () => {
  const { alice, device, world: activeWorld } = await startAliceWorld();
  const before = await serverOrganizationIds(device);

  // 1) Cleared when organization memberships listing reports the org.
  const listing = await interruptCreateAndRestart(
    activeWorld,
    alice,
    device,
    "after-response",
    () => device.sdk.session.createOrganization(options),
  );
  const memberships =
    await listing.restarted.sdk.organizations.memberships.refresh();
  expect(
    memberships?.some(
      (entry) => entry.organizationId === listing.organizationId,
    ),
  ).toBe(true);
  await expectDeliberateCreateMakesNewOrg(
    listing.restarted,
    options,
    listing.organizationId,
    before.length + 2,
  );

  // 2) Cleared when the organization's read model is applied locally.
  const readModelOptions = { organizationProfileName: "Reading circle" };
  const readModel = await interruptCreateAndRestart(
    activeWorld,
    alice,
    listing.restarted,
    "after-response",
    () => listing.restarted.sdk.session.createOrganization(readModelOptions),
  );
  readModel.restarted.enterOrganization(readModel.organizationId);
  const directory =
    await readModel.restarted.sdk.organizations.loadDirectoryAndGroups();
  expect(directory?.directory.organizationId).toBe(readModel.organizationId);
  await expectDeliberateCreateMakesNewOrg(
    readModel.restarted,
    readModelOptions,
    readModel.organizationId,
    before.length + 4,
  );
  expectNoSecurityIncidents(activeWorld);
}, 180_000);

// Condition 5: if nobody retries createOrganization after an interrupted
// commit, verify the organization has its name and its system folders on both
// another device of the same user and on the authoring device after restart.
test("an abandoned committed organization still exposes its name and system folders on another device and after restart", async () => {
  const { alice, device, world: activeWorld } = await startAliceWorld();
  const other = await activeWorld.restartDevice(
    alice,
    await activeWorld.newDevice(alice),
  );
  const { organizationId: abandonedOrgId, restarted } =
    await interruptCreateAndRestart(
      activeWorld,
      alice,
      device,
      "after-response",
      () =>
        createOrganizationViaEngine(
          device.engine,
          device.sdk,
          device.apiOrigin,
          {
            organizationProfileName: "Abandoned club",
          },
        ),
    );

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
  expectNoSecurityIncidents(activeWorld);
}, 180_000);
