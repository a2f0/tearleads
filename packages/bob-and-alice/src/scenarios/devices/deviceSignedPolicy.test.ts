import { expect, test } from "bun:test";
import { parseArtifactSigner } from "@tearleads/crypto";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import { createTeamGroup, useScenarioWorld } from "../scenarioSetup.testUtils";
import {
  enrollAdditionalDevice,
  expectDeviceSignedPrincipalPolicy,
  fetchAuthedJson,
} from "./deviceScenario.testUtils";

keepPersistentDeviceBacking("restarts enrolled devices");

const scenario = useScenarioWorld();

test("enrolled devices sign group policies, leave requests, org-manager revokes, and device removals end to end", async () => {
  const world = await scenario.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const aliceRoot = world.root(alice);

  // Restart both devices so each signs in with its enrolled device key.
  const aliceLaptop = await world.restartDevice(alice);
  const bobLaptop = await world.restartDevice(bob);
  await world.addToOrganization(alice, bob);

  // Alice's enrolled device creates a group, adds Bob, shares a folder, and
  // also shares a folder directly with Bob so Org Manager revoke uses the
  // direct-subject container revoke path.
  const teamGroup = await createTeamGroup(
    world,
    alice,
    [bob],
    "DeviceSignedTeam",
  );
  const groupFolder = await world.createFolder(alice, aliceRoot, "TeamDocs");
  const groupDoc = await world.createDocument(alice, groupFolder, "hello");
  await world.shareWithGroup(alice, groupFolder, teamGroup, "write");
  await expectAccess(world, groupDoc);

  // Verify the committed group policy state is device-signed.
  await expectDeviceSignedPrincipalPolicy(aliceLaptop, "group", teamGroup.id);

  // Bob's enrolled device files a device-signed leave request and Alice's
  // device verifies and displays it in the organization directory.
  const aliceOrgId = aliceLaptop.sdk.session.organizationId;
  expect(aliceOrgId).not.toBeNull();
  if (!aliceOrgId) throw new Error("expected alice organizationId");
  const leaveResult =
    await bobLaptop.sdk.organizations.memberships.setLeaveRequested(
      aliceOrgId,
      true,
    );
  expect(leaveResult.status).toBe("updated");
  // The device checks the request after it read the directory.
  await aliceLaptop.sdk.organizations.loadDirectoryAndGroups();
  await aliceLaptop.idle();
  const directory =
    await aliceLaptop.sdk.organizations.loadLocalDirectoryAndGroups();
  const bobEntry = directory?.directory.users.find(
    (entry) => entry.userId === bob.userId,
  );
  expect(bobEntry?.leaveRequest).not.toBeNull();
  if (!bobEntry?.leaveRequest) {
    throw new Error("expected verified device-signed leave request");
  }
  expect(parseArtifactSigner(bobEntry.leaveRequest.signerDeviceId).kind).toBe(
    "device",
  );

  // Direct-user grant revoked through Org Manager (`revokeOrganizationGrant`)
  // signs its `container.revoke` access event with Alice's enrolled device key.
  const directFolder = await world.createFolder(alice, aliceRoot, "DirectDoc");
  await world.shareWithUser(alice, directFolder, bob);
  const revokeReceipt = await aliceLaptop.sdk.organizations.revokeGrant({
    containerId: directFolder.id,
    subjectId: bob.userId,
    subjectType: "user",
  });
  expect(revokeReceipt).toMatchObject({ containerId: directFolder.id });

  // Alice enrolls a second device and removes it from her laptop; verify the
  // removal link in her device chain is signed by her laptop device (not root).
  const { deviceId: phoneDeviceId } = await enrollAdditionalDevice(
    world,
    alice,
  );
  expect(phoneDeviceId).toBeTruthy();
  const removed = await aliceLaptop.sdk.devices.remove(phoneDeviceId);
  expect(removed.status).toBe("removed");

  const chain = await fetchAuthedJson<{
    links: Array<{
      state: { signerKind: string; signerDeviceId: string | null };
    }>;
  }>(aliceLaptop, `/auth/device-states/${alice.userId}`);
  const latestLink = chain.links.at(-1);
  expect(latestLink?.state.signerKind).toBe("device");
  expect(latestLink?.state.signerDeviceId).not.toBeNull();

  // Alice's laptop creates an additional organization signed by her device key.
  const createdOrg = await aliceLaptop.sdk.session.createOrganization();
  expect(createdOrg).not.toBeNull();
  if (!createdOrg) throw new Error("expected created organization");
  await expectDeviceSignedPrincipalPolicy(
    aliceLaptop,
    "organization",
    createdOrg.organizationId,
  );

  await expectNoSecurityIncidents(world);
}, 120_000);
