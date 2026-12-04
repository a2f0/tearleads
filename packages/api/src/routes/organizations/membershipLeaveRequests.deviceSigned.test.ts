import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizations, users } from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deviceSignerName,
  generateUserDeviceKeys,
  signOrganizationLeaveRequest,
  toFingerprint,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { fetchUserDeviceChain } from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";

type TestActor = ReturnType<typeof createTestUser>;

async function commitDeviceChange(
  user: TestActor,
  change: {
    readonly add?: ReturnType<typeof generateUserDeviceKeys>;
    readonly removeDeviceId?: string;
    readonly signedAt: string;
  },
) {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  expect(chainRes.status).toBe(200);
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  invariant(verified.ok, "expected valid device chain");
  const authored = await authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: change.add
      ? [
          {
            deviceId: change.add.deviceId,
            signingPublicKey: change.add.signingKeyPair.signingPublicKey,
            encapsulationPublicKey: change.add.encapsulationKeyPair.publicKey,
            label: "Secondary",
          },
        ]
      : [],
    removeDeviceIds: change.removeDeviceId ? [change.removeDeviceId] : [],
    keyEpochSecrets: change.removeDeviceId
      ? [user.userKeyEpochSecret, createUserKeyEpochSecret()]
      : [user.userKeyEpochSecret],
    signer: { kind: "root", signingPrivateKey: user.signing.signingPrivateKey },
    signedAt: change.signedAt,
  });
  const res = await routeApp.fetch(
    new Request("http://localhost/auth/device-state", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(authored.bundle),
    }),
  );
  expect(res.status).toBe(200);
  const stateHash = authored.progress.stateHashes.at(-1);
  invariant(stateHash, "expected stateHash");
  return stateHash;
}

test("device-signed leave requests enforce active device status and signer name binding", async () => {
  const founder = createTestUser();
  const member = createTestUser();
  await registerUser(founder);
  await authenticate(founder);
  await registerUser(member);
  await authenticate(member);
  const [org] = await db
    .select({
      memberGroupId: organizations.memberGroupId,
      organizationId: organizations.id,
    })
    .from(users)
    .innerJoin(organizations, eq(organizations.id, users.defaultOrganizationId))
    .where(eq(users.id, founder.userId))
    .limit(1);
  invariant(org, "expected founder organization");
  await addOrganizationMember({
    actor: founder,
    member,
    organizationId: org.organizationId,
  });

  const device = generateUserDeviceKeys();
  const stateHash = await commitDeviceChange(member, {
    add: device,
    signedAt: "2026-09-01T00:00:00.000Z",
  });
  const signerDeviceId = deviceSignerName({
    deviceId: device.deviceId,
    stateHash,
  });
  const signerKeyFingerprint = await toFingerprint(
    device.signingKeyPair.signingPublicKey,
  );
  const membersState = await getCurrentPrincipalState(
    "group",
    org.memberGroupId,
    db,
  );
  invariant(membersState, "expected Members state");

  const putLeave = (body: unknown) =>
    routeApp.fetch(
      new Request(
        `http://localhost/organization-memberships/${org.organizationId}/leave-request`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${member.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      ),
    );
  const base = {
    membersHead: {
      keyEpoch: membersState.keyEpoch,
      keyFingerprint: membersState.keyFingerprint,
      principalId: org.memberGroupId,
      stateHash: membersState.stateHash,
      version: membersState.version,
    },
    organizationId: org.organizationId,
    requestedAt: new Date().toISOString(),
    userId: member.userId,
  };

  // Root key claiming a device signer name is rejected.
  expect(
    (
      await putLeave(
        signOrganizationLeaveRequest(
          { ...base, signerDeviceId, signerKeyFingerprint: member.fingerprint },
          member.signing,
        ),
      )
    ).status,
  ).toBe(400);

  // Active device key succeeds.
  expect(
    (
      await putLeave(
        signOrganizationLeaveRequest(
          { ...base, signerDeviceId, signerKeyFingerprint },
          device.signingKeyPair,
        ),
      )
    ).status,
  ).toBe(200);

  // Removed device key is rejected on fresh leave requests.
  await commitDeviceChange(member, {
    removeDeviceId: device.deviceId,
    signedAt: "2026-09-02T00:00:00.000Z",
  });
  expect(
    (
      await putLeave(
        signOrganizationLeaveRequest(
          { ...base, signerDeviceId, signerKeyFingerprint },
          device.signingKeyPair,
        ),
      )
    ).status,
  ).toBe(400);
});
