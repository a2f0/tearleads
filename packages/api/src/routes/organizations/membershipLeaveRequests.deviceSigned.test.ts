import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizations, users } from "@tearleads/api-shared/schema";
import {
  deviceSignerName,
  generateUserDeviceKeys,
  signOrganizationLeaveRequest,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { commitDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { authenticate } from "../../../test/helpers/authenticate";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";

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
  const { stateHash } = await commitDeviceChange(member, {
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
  const spoofedRes = await putLeave(
    signOrganizationLeaveRequest(
      { ...base, signerDeviceId, signerKeyFingerprint: member.fingerprint },
      member.signing,
    ),
  );
  expect(spoofedRes.status).toBe(400);
  expect((await spoofedRes.json()) as { error?: string }).toEqual({
    error: "Leave request signature is invalid",
  });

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
  const removedRes = await putLeave(
    signOrganizationLeaveRequest(
      { ...base, signerDeviceId, signerKeyFingerprint },
      device.signingKeyPair,
    ),
  );
  expect(removedRes.status).toBe(400);
  expect((await removedRes.json()) as { error?: string }).toEqual({
    error: "Leave request signature is invalid",
  });
});
