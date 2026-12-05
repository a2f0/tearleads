import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deviceSignerName,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  type SigningKeyPair,
  signOrganizationLeaveRequest,
  toFingerprint,
} from "@tearleads/crypto";
import { TEST_LEAVE_REQUEST_MEMBERS_HEAD } from "../../../../test/helpers/data/leaveRequestFixtures";
import {
  organizationReadModelDirectory as directory,
  organizationReadModelDirectoryUser as directoryUser,
} from "../../../../test/helpers/data/organizationReadModelPersistenceFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../data/trustedUserIdentity/testFixtures";
import type { OrganizationDirectoryAndGroups } from "../readModel";
import type { LeaveRequestMembershipCheck } from "./leaveRequestMembership";
import { withVerifiedLeaveRequests } from "./leaveRequestVerification";

const ORGANIZATION_ID = "6a1f3c2e-8d4b-4f6a-9c1e-2b3d4e5f6a7b";
const MEMBER_ID = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";

async function leaveRequest(keys: SigningKeyPair) {
  return signOrganizationLeaveRequest(
    {
      membersHead: TEST_LEAVE_REQUEST_MEMBERS_HEAD,
      organizationId: ORGANIZATION_ID,
      requestedAt: "2026-10-22T12:00:00.000Z",
      signerDeviceId: "root",
      signerKeyFingerprint: await toFingerprint(keys.signingPublicKey),
      userId: MEMBER_ID,
    },
    keys,
  );
}

function directoryWith(
  request: Awaited<ReturnType<typeof leaveRequest>>,
): OrganizationDirectoryAndGroups {
  return {
    directory: {
      ...directory(ORGANIZATION_ID, {
        users: [
          directoryUser(MEMBER_ID, {
            leaveRequest: request,
          }),
        ],
      }),
      currentUser: { isOrgAdmin: true },
    },
    groups: [],
    memberGroupId: "members",
    readModelCursor: "cursor-1",
  };
}

const member = generateSigningSeedAndKeyPair();
const trustedMember = createTestTrustedUserIdentityResolver({
  signingKeyFingerprint: await toFingerprint(member.signingPublicKey),
  signingPublicKey: member.signingPublicKey,
  userId: MEMBER_ID,
});

async function shownRequest(
  result: OrganizationDirectoryAndGroups,
  resolveTrustedUserIdentity = trustedMember,
  membershipIsCurrent: LeaveRequestMembershipCheck = async () => true,
) {
  return (
    await withVerifiedLeaveRequests(result, {
      membershipIsCurrent,
      resolveTrustedUserIdentity,
    })
  )?.directory.users[0]?.leaveRequest;
}

test("a request the member signed is shown", async () => {
  const genuine = await leaveRequest(member);
  expect(await shownRequest(directoryWith(genuine))).toEqual(genuine);
});

test("a request the server signed itself is not shown", async () => {
  const server = generateSigningSeedAndKeyPair();
  // The forged request verifies against the server's own key, but not
  // against the member's trusted identity.
  expect(
    await shownRequest(directoryWith(await leaveRequest(server))),
  ).toBeNull();
});

test("a request whose member cannot be trusted yet is not shown", async () => {
  expect(
    await shownRequest(
      directoryWith(await leaveRequest(member)),
      async () => null,
    ),
  ).toBeNull();
});

test("a signed request from a membership that has since ended is not shown", async () => {
  const genuine = await leaveRequest(member);
  expect(
    await shownRequest(
      directoryWith(genuine),
      trustedMember,
      async (request) => request !== genuine,
    ),
  ).toBeNull();
});

test("device-signed leave requests require a matching active device on the member's chain", async () => {
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const activeDevice = generateUserDeviceKeys();
  const removedDevice = generateUserDeviceKeys();
  const epoch1 = createUserKeyEpochSecret();
  const epoch2 = createUserKeyEpochSecret();
  const chainIdentity = {
    rootRecoveryPublicKey: rootRecovery.publicKey,
    rootSigningPublicKey: rootSigning.signingPublicKey,
    userId: MEMBER_ID,
  };
  const v1 = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: activeDevice.deviceId,
        encapsulationPublicKey: activeDevice.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Laptop",
        signingPublicKey: activeDevice.signingKeyPair.signingPublicKey,
      },
      {
        deviceId: removedDevice.deviceId,
        encapsulationPublicKey: removedDevice.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Old Phone",
        signingPublicKey: removedDevice.signingKeyPair.signingPublicKey,
      },
    ],
    identity: chainIdentity,
    keyEpochSecrets: [epoch1],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-10-20T00:00:00.000Z",
    signer: { kind: "root", signingPrivateKey: rootSigning.signingPrivateKey },
  });
  const v1Hash = v1.progress.stateHashes.at(-1);
  if (!v1Hash) throw new Error("expected v1 hash");
  const v2 = await authorUserDeviceState({
    addDevices: [],
    identity: chainIdentity,
    keyEpochSecrets: [epoch1, epoch2],
    progress: v1.progress,
    removeDeviceIds: [removedDevice.deviceId],
    signedAt: "2026-10-21T00:00:00.000Z",
    signer: {
      deviceId: activeDevice.deviceId,
      kind: "device",
      signingPrivateKey: activeDevice.signingKeyPair.signingPrivateKey,
    },
  });
  const v2Hash = v2.progress.stateHashes.at(-1);
  if (!v2Hash) throw new Error("expected v2 hash");

  const baseResolver = createTestTrustedUserIdentityResolver({
    encapsulationKeyFingerprint: await toFingerprint(rootRecovery.publicKey),
    encapsulationPublicKey: rootRecovery.publicKey,
    signingKeyFingerprint: await toFingerprint(rootSigning.signingPublicKey),
    signingPublicKey: rootSigning.signingPublicKey,
    userId: MEMBER_ID,
  });
  const resolver = Object.assign(
    async (userId: string) => baseResolver(userId),
    {
      userDeviceChain: async () => v2.progress,
    },
  );

  // 1. Valid active device leave request is shown.
  const activeFp = await toFingerprint(
    activeDevice.signingKeyPair.signingPublicKey,
  );
  const validDeviceRequest = await signOrganizationLeaveRequest(
    {
      membersHead: TEST_LEAVE_REQUEST_MEMBERS_HEAD,
      organizationId: ORGANIZATION_ID,
      requestedAt: "2026-10-22T12:00:00.000Z",
      signerDeviceId: deviceSignerName({
        deviceId: activeDevice.deviceId,
        stateHash: v2Hash,
      }),
      signerKeyFingerprint: activeFp,
      userId: MEMBER_ID,
    },
    activeDevice.signingKeyPair,
  );
  expect(
    await shownRequest(directoryWith(validDeviceRequest), resolver),
  ).toEqual(validDeviceRequest);

  // 2. Wrong device citation (mismatched device ID) is dropped.
  const wrongDeviceRequest = await signOrganizationLeaveRequest(
    {
      membersHead: TEST_LEAVE_REQUEST_MEMBERS_HEAD,
      organizationId: ORGANIZATION_ID,
      requestedAt: "2026-10-22T12:00:00.000Z",
      signerDeviceId: deviceSignerName({
        deviceId: crypto.randomUUID(),
        stateHash: v2Hash,
      }),
      signerKeyFingerprint: activeFp,
      userId: MEMBER_ID,
    },
    activeDevice.signingKeyPair,
  );
  expect(
    await shownRequest(directoryWith(wrongDeviceRequest), resolver),
  ).toBeNull();

  // 3. Mismatched fingerprint is dropped.
  const removedFp = await toFingerprint(
    removedDevice.signingKeyPair.signingPublicKey,
  );
  const wrongFpRequest = await signOrganizationLeaveRequest(
    {
      membersHead: TEST_LEAVE_REQUEST_MEMBERS_HEAD,
      organizationId: ORGANIZATION_ID,
      requestedAt: "2026-10-22T12:00:00.000Z",
      signerDeviceId: deviceSignerName({
        deviceId: activeDevice.deviceId,
        stateHash: v2Hash,
      }),
      signerKeyFingerprint: removedFp,
      userId: MEMBER_ID,
    },
    activeDevice.signingKeyPair,
  );
  expect(
    await shownRequest(directoryWith(wrongFpRequest), resolver),
  ).toBeNull();

  // 4. Leave request signed by a removed device citing pre-removal v1 is dropped.
  const removedDeviceRequest = await signOrganizationLeaveRequest(
    {
      membersHead: TEST_LEAVE_REQUEST_MEMBERS_HEAD,
      organizationId: ORGANIZATION_ID,
      requestedAt: "2026-10-22T12:00:00.000Z",
      signerDeviceId: deviceSignerName({
        deviceId: removedDevice.deviceId,
        stateHash: v1Hash,
      }),
      signerKeyFingerprint: removedFp,
      userId: MEMBER_ID,
    },
    removedDevice.signingKeyPair,
  );
  expect(
    await shownRequest(directoryWith(removedDeviceRequest), resolver),
  ).toBeNull();
});
