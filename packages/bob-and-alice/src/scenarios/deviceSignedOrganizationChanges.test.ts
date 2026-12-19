import { afterEach, expect, test } from "bun:test";
import { LEGAL_TERMS_VERSION } from "@tearleads/client-sdk";
import {
  createIdentitySeedPhraseFromEntropy,
  parseArtifactSigner,
} from "@tearleads/crypto";
import type { Device } from "../harness/device";
import { World } from "../harness/world";

let world: World | null = null;
const extraDevices: Device[] = [];

afterEach(() => {
  for (const device of extraDevices.splice(0)) {
    device.dispose();
  }
  world?.dispose();
  world = null;
});

/** Registers an account by seed phrase, and recovers it on a blank install. */
async function recoverOnBlankInstall(activeWorld: World): Promise<Device> {
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x56),
  );
  const first = await activeWorld.openBlankDevice("lost-laptop");
  extraDevices.push(first);
  await first.sdk.identity.importSeedPhrase(seedPhrase);
  await first.sdk.session.bootstrapLocalRootContainer();
  const registered = await first.sdk.session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  if (
    !registered ||
    "status" in registered ||
    !(await first.sdk.session.login(registered.challenge))
  ) {
    throw new Error("Failed to register seed-backed account");
  }
  const recovered = await activeWorld.openBlankDevice("new-laptop");
  const outcome = await recovered.sdk.devices.recoverWithSeedPhrase(
    seedPhrase,
    { label: "New laptop", removeOtherDevices: true },
  );
  expect(outcome).toMatchObject({ status: "recovered" });
  return recovered;
}

function expectNoSecretKeyOnThePage(device: Device): void {
  const { identity, runtime } = device.sdk;
  expect(identity.signingKeyPair).toBeNull();
  expect(identity.encapsulationKeyPair).toBeNull();
  expect(runtime.input().crypto.userEncryptionSecretKeys ?? []).toEqual([]);
}

/** The newest version in the organization's history, and in the group's. */
async function newestHistoryVersions(device: Device, groupId: string) {
  const { organizations } = device.sdk;
  const organization = await organizations.loadPolicyHistory();
  const group = await organizations.loadGroupPresentationDetails(groupId);
  expect(group.policyHistoryError).toBeUndefined();
  return [organization, group.policyHistory].map(
    (history) => history?.entries[0]?.version ?? 0,
  );
}

async function groupSignerKind(device: Device, groupId: string) {
  const response = await fetch(
    `${device.apiOrigin}/principals/group/${groupId}/policy?afterVersion=0`,
    { headers: { authorization: `Bearer ${device.sdk.session.authToken}` } },
  );
  expect(response.status).toBe(200);
  const bundle = (await response.json()) as {
    currentState: { signerDeviceId: string };
  };
  return parseArtifactSigner(bundle.currentState.signerDeviceId).kind;
}

test("a recovered install changes its organization with its device key, and again after a restart", async () => {
  const activeWorld = await World.create();
  world = activeWorld;
  const bob = await activeWorld.register("bob");
  const bobLaptop = await activeWorld.restartDevice(bob);
  const recovered = await recoverOnBlankInstall(activeWorld);
  expectNoSecretKeyOnThePage(recovered);

  const organization = await recovered.sdk.session.createOrganization({
    organizationProfileName: "Recovered team",
  });
  if (!organization) throw new Error("expected an organization");
  recovered.enterOrganization(organization.organizationId);
  await recovered.sdk.organizations.startTrial();
  await recovered.idle();
  await recovered.sdk.userIdentities.verifyLink(
    await bobLaptop.sdk.userIdentities.createLink("https://app.example.test"),
  );
  const group = await recovered.sdk.organizations.createGroup("Readers");
  const directory = await recovered.sdk.organizations.loadDirectoryAndGroups();
  if (!directory?.memberGroupId) throw new Error("expected memberGroupId");
  for (const [groupId, expectedGroupName] of [
    [directory.memberGroupId, "Members"],
    [group.groupId, "Readers"],
  ] as const) {
    await recovered.sdk.organizations.addUserToGroup({
      expectedGroupName,
      groupId,
      targetUserId: bob.userId,
    });
  }
  const tree = await recovered.tree();
  const folder = await tree.createChild(organization.containerId, "Shared");
  if (!folder) throw new Error("expected a folder");
  await recovered.idle();
  expect(
    await tree.shareWithGroup(folder.id, group.groupId, "read", {
      expectedGroupName: "Readers",
    }),
  ).toBe(true);
  expect(await tree.shareWithUser(folder.id, bob.userId, "write")).toBe(true);
  await recovered.idle();
  expect(await groupSignerKind(recovered, group.groupId)).toBe("device");

  // Everything below runs on the keys that the engine stored.
  const restarted = await recovered.restart();
  extraDevices.push(restarted);
  expectNoSecretKeyOnThePage(restarted);
  const { organizations } = restarted.sdk;
  const reopened = await organizations.loadDirectoryAndGroups();
  expect(
    reopened?.groups.find(({ groupId }) => groupId === group.groupId)?.name,
  ).toBe("Readers");
  // The engine shows only versions whose device signature it has verified.
  const [organizationVersion = 0, groupVersion = 0] =
    await newestHistoryVersions(restarted, group.groupId);
  expect(organizationVersion).toBeGreaterThan(1);
  expect(groupVersion).toBeGreaterThan(1);
  for (const subject of [
    { subjectId: bob.userId, subjectType: "user" },
    { subjectId: group.groupId, subjectType: "group" },
  ] as const) {
    await organizations.revokeGrant({ containerId: folder.id, ...subject });
  }
  await organizations.removeUserFromGroup({
    expectedGroupName: "Readers",
    groupId: group.groupId,
    removedUserId: bob.userId,
  });
  expect(await groupSignerKind(restarted, group.groupId)).toBe("device");
  await organizations.deleteGroup(group.groupId);
  const remaining = await organizations.loadDirectoryAndGroups();
  expect(remaining?.groups.map(({ groupId }) => groupId)).not.toContain(
    group.groupId,
  );
  expect(restarted.incidents).toEqual([]);
}, 180_000);
