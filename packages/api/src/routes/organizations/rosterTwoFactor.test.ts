import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  enableTwoFactorForTest,
  twoFactorRequest,
} from "../../../test/helpers/auth/twoFactor";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizations/organizationMember";
import { loadOrganizationReadModelSnapshot } from "../../../test/helpers/organizations/organizationReadModel";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

async function organizationWithMember(): Promise<{
  readonly actor: TestUser;
  readonly member: TestUser;
  readonly memberOrganizationId: string;
  readonly organizationId: string;
}> {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const member = createTestUser();
  const memberOrganizationId =
    await registerAndAuthenticateWithOrganization(member);
  await addMemberGroupUser({
    actor,
    memberUserId: member.userId,
    organizationId,
  });
  return { actor, member, memberOrganizationId, organizationId };
}

function setRequirement(input: {
  readonly organizationId: string;
  readonly required: boolean;
  readonly token: string;
  readonly userId: string;
}) {
  return routeApp.request(
    `/organizations/${input.organizationId}/roster/${input.userId}/two-factor`,
    {
      body: JSON.stringify({ required: input.required }),
      headers: {
        Authorization: `Bearer ${input.token}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
    },
  );
}

function readModel(organizationId: string, token: string) {
  return routeApp.request(`/organizations/${organizationId}/read-model`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("only an administrator sets a member's two-factor requirement", async () => {
  const { actor, member, organizationId } = await organizationWithMember();

  const byMember = await setRequirement({
    organizationId,
    required: true,
    token: member.token,
    userId: member.userId,
  });
  expect(byMember.status).toBe(403);

  const byAdmin = await setRequirement({
    organizationId,
    required: true,
    token: actor.token,
    userId: member.userId,
  });
  expect(byAdmin.status).toBe(200);
  expect(await byAdmin.json()).toMatchObject({
    twoFactorRequired: true,
    userId: member.userId,
  });

  const snapshot = await loadOrganizationReadModelSnapshot(
    actor,
    organizationId,
  );
  const listed = snapshot.lanes.directory.users.find(
    (user) => user.userId === member.userId,
  );
  expect(listed?.twoFactorRequired).toBe(true);

  const missing = await setRequirement({
    organizationId,
    required: true,
    token: actor.token,
    userId: crypto.randomUUID(),
  });
  expect(missing.status).toBe(404);
});

test("a required member is refused the organization until two-factor is on", async () => {
  const { actor, member, memberOrganizationId, organizationId } =
    await organizationWithMember();
  const before = member.token;
  expect((await readModel(organizationId, before)).status).toBe(200);

  await setRequirement({
    organizationId,
    required: true,
    token: actor.token,
    userId: member.userId,
  });

  // The requirement change revoked the member's session without a second factor.
  expect((await readModel(organizationId, before)).status).toBe(401);

  await authenticate(member);
  // The member's status names the organization holding the requirement.
  expect(await (await twoFactorRequest(member.token, "")).json()).toMatchObject(
    { requiredByOrganizationIds: [organizationId], sessionVerified: false },
  );
  const refused = await readModel(organizationId, member.token);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    organizationId,
  });
  // Other organizations stay open, and so does turning two-factor on.
  expect((await readModel(memberOrganizationId, member.token)).status).toBe(
    200,
  );

  await enableTwoFactorForTest(member);
  expect((await readModel(organizationId, member.token)).status).toBe(200);
});

test("lifting a requirement keeps sessions that passed a second factor", async () => {
  const { actor, member, organizationId } = await organizationWithMember();
  await enableTwoFactorForTest(member);
  await setRequirement({
    organizationId,
    required: true,
    token: actor.token,
    userId: member.userId,
  });
  expect((await readModel(organizationId, member.token)).status).toBe(200);

  const lifted = await setRequirement({
    organizationId,
    required: false,
    token: actor.token,
    userId: member.userId,
  });
  expect(lifted.status).toBe(200);
  const status = await twoFactorRequest(member.token, "");
  expect(status.status).toBe(200);
  invariant(
    (await status.json()).sessionVerified === true,
    "expected the verified session to survive",
  );
});

test("disabled roster members are excluded from two-factor standing and cannot be toggled", async () => {
  const { actor, member, memberOrganizationId, organizationId } =
    await organizationWithMember();

  expect(
    (
      await setRequirement({
        organizationId,
        required: true,
        token: actor.token,
        userId: member.userId,
      })
    ).status,
  ).toBe(200);
  // Simulate a legacy disabled row that still carries twoFactorRequired=true.
  await db
    .update(organizationRosterEntries)
    .set({
      disabledAt: new Date(),
      disabledByUserId: actor.userId,
      status: "disabled",
    })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.userId, member.userId),
      ),
    );

  await authenticate(member);
  expect(await (await twoFactorRequest(member.token, "")).json()).toMatchObject(
    {
      enabled: false,
      requiredByOrganizationIds: [],
      sessionVerified: false,
    },
  );
  expect((await readModel(memberOrganizationId, member.token)).status).toBe(
    200,
  );

  // Org admin cannot toggle twoFactorRequired or revoke a disabled user's session.
  for (const required of [true, false]) {
    expect(
      (
        await setRequirement({
          organizationId,
          required,
          token: actor.token,
          userId: member.userId,
        })
      ).status,
    ).toBe(404);
    expect((await readModel(memberOrganizationId, member.token)).status).toBe(
      200,
    );
  }
});

test("disabling suspends two-factor standing and re-activating revokes unverified sessions immediately", async () => {
  const { actor, member, memberOrganizationId, organizationId } =
    await organizationWithMember();
  expect(
    (
      await setRequirement({
        organizationId,
        required: true,
        token: actor.token,
        userId: member.userId,
      })
    ).status,
  ).toBe(200);

  // Remove member via policy-commit so the roster entry transitions to disabled.
  await removeMemberGroupUser({
    actor,
    memberUserId: member.userId,
    organizationId,
  });

  // Member opens an unverified session while disabled; org requirement is absent.
  await authenticate(member);
  const preReactivationToken = member.token;
  expect(
    await (await twoFactorRequest(preReactivationToken, "")).json(),
  ).toMatchObject({
    enabled: false,
    requiredByOrganizationIds: [],
    sessionVerified: false,
  });
  expect(
    (await readModel(memberOrganizationId, preReactivationToken)).status,
  ).toBe(200);

  // Re-activating the member preserves twoFactorRequired and revokes the
  // pre-reactivation unverified session immediately (no activity-throttle gap).
  await addMemberGroupUser({
    actor,
    memberUserId: member.userId,
    organizationId,
  });
  expect((await readModel(organizationId, preReactivationToken)).status).toBe(
    401,
  );

  // Re-authenticating applies the preserved requirement immediately.
  await authenticate(member);
  expect(await (await twoFactorRequest(member.token, "")).json()).toMatchObject(
    {
      enabled: false,
      requiredByOrganizationIds: [organizationId],
      sessionVerified: false,
    },
  );
  const refused = await readModel(organizationId, member.token);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    organizationId,
  });
});
