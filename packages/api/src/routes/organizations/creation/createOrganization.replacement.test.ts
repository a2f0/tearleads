import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling, users } from "@tearleads/api-shared/schema";
import { authChallengeSigningBytes, sign } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  isCreateOrganizationResponse,
  isVerifyResponse,
  OrganizationReadModelResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  requestChallenge,
  submitCreateOrganization,
  submitVerify,
} from "../../../../test/helpers/api";
import {
  createPurgedOrganizationActor,
  expectOrganizationProvisioningRolledBack,
} from "../../../../test/helpers/organizations/provisioningFixtures";
import { routeApp } from "../../../routeApp";
import { runStartOrganizationTrialWorkflow } from "../../../workflows/billing/organizationBilling";
import { assertOrganizationCanSync } from "../../../workflows/billing/organizationSyncEligibility";

async function reauthenticateOrganizationId(user: TestUser): Promise<string> {
  const challengeResponse = await requestChallenge(user.fingerprint);
  expect(challengeResponse.status).toBe(200);
  const challengeBody: unknown = await challengeResponse.json();
  invariant(
    typeof challengeBody === "object" &&
      challengeBody !== null &&
      typeof Reflect.get(challengeBody, "challenge") === "string",
    "expected challenge",
  );
  const challengeHex = Reflect.get(challengeBody, "challenge");
  invariant(typeof challengeHex === "string", "expected challenge string");
  const signature = sign(
    authChallengeSigningBytes({
      apiOrigin: "http://localhost",
      challengeHex,
      fingerprint: user.fingerprint,
    }),
    user.signing.signingPrivateKey,
  );
  const response = await submitVerify(user.fingerprint, signature);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  invariant(
    isVerifyResponse(body) && body.authenticated,
    "expected authenticated response",
  );
  user.token = body.token;
  return body.organizationId;
}

test("replacement creation returns one winner to competing devices", async () => {
  const { oldOrganizationId, user } = await createPurgedOrganizationActor();
  const firstBody = await createOrganizationRequestBody(user, {
    replacesOrganizationId: oldOrganizationId,
  });
  const secondBody = await createOrganizationRequestBody(user, {
    replacesOrganizationId: oldOrganizationId,
  });

  const firstResponse = await submitCreateOrganization(user, firstBody);
  expect(firstResponse.status).toBe(200);
  const winner: unknown = await firstResponse.json();
  invariant(isCreateOrganizationResponse(winner), "expected replacement");
  const secondResponse = await submitCreateOrganization(user, secondBody);
  expect(secondResponse.status).toBe(200);
  expect(await secondResponse.json()).toEqual(winner);
  expect(winner.organizationId).toBe(firstBody.organizationId);
  expect(winner.readModel).toBeUndefined();
  await expectOrganizationProvisioningRolledBack({
    organizationId: secondBody.organizationId,
  });
  const [replacementBilling] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, winner.organizationId));
  expect(replacementBilling?.status).toBe("local");
  const [waitingUser] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  expect(waitingUser?.defaultOrganizationId).toBe(oldOrganizationId);
  expect(
    (
      await submitCreateOrganization(user, {
        ...secondBody,
        finalizeReplacement: true,
      })
    ).status,
  ).toBe(409);
  expect(await reauthenticateOrganizationId(user)).toBe(oldOrganizationId);
  await expect(
    assertOrganizationCanSync(db, winner.organizationId, user.userId),
  ).rejects.toMatchObject({
    organizationId: winner.organizationId,
    reason: "billing_inactive",
    status: 402,
  });

  await runStartOrganizationTrialWorkflow(
    db,
    winner.organizationId,
    user.userId,
  );
  await expect(
    assertOrganizationCanSync(db, winner.organizationId, user.userId),
  ).resolves.toBeUndefined();

  const preFinalizeRes = await routeApp.request(
    `/organizations/${winner.organizationId}/read-model`,
    { headers: { Authorization: `Bearer ${user.token}` } },
  );
  expect(preFinalizeRes.status).toBe(200);
  const preFinalize = OrganizationReadModelResponseSchema.parse(
    await preFinalizeRes.json(),
  );
  expect(preFinalize.mode).toBe("snapshot");
  expect(
    preFinalize.lanes.directory?.users[0]?.isPersonalOrganizationOwner,
  ).toBe(false);

  const finalizationResponse = await submitCreateOrganization(user, {
    ...secondBody,
    finalizeReplacement: true,
  });
  expect(finalizationResponse.status).toBe(200);
  expect(await finalizationResponse.json()).toEqual(winner);

  // Finalizing advances the directory lane cursor so a held pre-finalization
  // cursor observes isPersonalOrganizationOwner: true on its next delta.
  const deltaRes = await routeApp.request(
    `/organizations/${winner.organizationId}/read-model?${new URLSearchParams({ cursor: preFinalize.nextCursor })}`,
    { headers: { Authorization: `Bearer ${user.token}` } },
  );
  expect(deltaRes.status).toBe(200);
  const delta = OrganizationReadModelResponseSchema.parse(
    await deltaRes.json(),
  );
  expect(delta.mode).toBe("delta");
  expect(delta.nextCursor).not.toBe(preFinalize.nextCursor);
  expect(delta.lanes.directory?.users[0]?.isPersonalOrganizationOwner).toBe(
    true,
  );
  const freshRes = await routeApp.request(
    `/organizations/${winner.organizationId}/read-model`,
    { headers: { Authorization: `Bearer ${user.token}` } },
  );
  expect(freshRes.status).toBe(200);
  const fresh = OrganizationReadModelResponseSchema.parse(
    await freshRes.json(),
  );
  expect(fresh.nextCursor).toBe(delta.nextCursor);
  expect(fresh.lanes.directory).toEqual(delta.lanes.directory);

  expect(await reauthenticateOrganizationId(user)).toBe(winner.organizationId);
});
