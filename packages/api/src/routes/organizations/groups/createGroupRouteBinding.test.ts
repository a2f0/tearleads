import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { groups } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { postOrganizationGroup } from "../../../../test/helpers/organizations/groupRouteFixtures";
import { createGroupRequest } from "../../../../test/helpers/organizations/organizationGroup";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../../access/read/principalStateStore";

async function prepareGroupCreate(name: string) {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const groupId = crypto.randomUUID();
  const request = await createGroupRequest({ actor, groupId, name });
  return { actor, groupId, organizationId, request };
}

async function expectGroupRejected(
  groupId: string,
  response: Response,
  expectedStatus: number,
  expectedError: string,
) {
  expect(response.status).toBe(expectedStatus);
  expect(await response.json()).toEqual({ error: expectedError });
  expect(await getCurrentPrincipalState("group", groupId, db)).toBeNull();
  expect(await db.select().from(groups).where(eq(groups.id, groupId))).toEqual(
    [],
  );
}

test("group creation rejects plaintext listing names", async () => {
  const { actor, groupId, organizationId, request } =
    await prepareGroupCreate("Operators");
  const response = await postOrganizationGroup({
    actor,
    body: { ...request, name: "Executives" },
    organizationId,
    raw: true,
  });
  await expectGroupRejected(groupId, response, 400, "Invalid request");
});

test.each([
  [
    "organization id",
    400,
    "Encrypted group metadata scope does not match",
  ] as const,
  [
    "group and organization signers",
    400,
    "Group and organization policies must have the same signer and organization scope",
  ] as const,
  [
    "initial group principal type",
    400,
    "Initial group policy must target a group principal",
  ] as const,
  [
    "organization principal type",
    400,
    "Group and organization policies must have the same signer and organization scope",
  ] as const,
  [
    "authenticated signer",
    403,
    "Principal policy signer does not match authenticated requester",
  ] as const,
])(
  "group creation binds the signed organization successor to the route %s",
  async (mismatch, expectedStatus, expectedError) => {
    const { actor, groupId, organizationId, request } =
      await prepareGroupCreate("Mismatched successor");
    const differentId = crypto.randomUUID();
    let body = request;
    if (mismatch === "organization id") {
      body = {
        ...request,
        organizationPolicy: {
          ...request.organizationPolicy,
          state: {
            ...request.organizationPolicy.state,
            principalId: differentId,
          },
        },
      };
    } else if (mismatch === "group and organization signers") {
      body = {
        ...request,
        initialGroupPolicy: {
          ...request.initialGroupPolicy,
          state: {
            ...request.initialGroupPolicy.state,
            signerUserId: differentId,
          },
        },
      };
    } else if (mismatch === "initial group principal type") {
      body = {
        ...request,
        initialGroupPolicy: {
          ...request.initialGroupPolicy,
          state: {
            ...request.initialGroupPolicy.state,
            principalType: "organization",
          },
        },
      };
    } else if (mismatch === "organization principal type") {
      body = {
        ...request,
        organizationPolicy: {
          ...request.organizationPolicy,
          state: {
            ...request.organizationPolicy.state,
            principalType: "group",
          },
        },
      };
    } else {
      body = {
        ...request,
        initialGroupPolicy: {
          ...request.initialGroupPolicy,
          state: {
            ...request.initialGroupPolicy.state,
            signerUserId: differentId,
          },
        },
        organizationPolicy: {
          ...request.organizationPolicy,
          state: {
            ...request.organizationPolicy.state,
            signerUserId: differentId,
          },
        },
      };
    }

    const response = await postOrganizationGroup({
      actor,
      body,
      organizationId,
      raw: true,
    });
    await expectGroupRejected(groupId, response, expectedStatus, expectedError);
  },
);
