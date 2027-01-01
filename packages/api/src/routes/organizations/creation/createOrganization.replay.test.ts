import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationRosterEntries,
  organizations,
  users,
} from "@tearleads/api-shared/schema";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { isCreateOrganizationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import { authenticate } from "../../../../test/helpers/authenticate";
import {
  readContainerParentLanePage,
  requestSingleContainerParentLane,
} from "../../../../test/helpers/containers/containerParentLaneQuery";
import {
  createPureApiChild,
  fetchContainerProjection,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import { registerUser } from "../../../../test/helpers/registerUser";
import { runStartOrganizationTrialWorkflow } from "../../../workflows/billing/organizationBilling";
import { recordOrganizationCreationReplay } from "../../../workflows/organizations/provision/organizationCreationReplay";

async function actor() {
  const user = createTestUser();
  await registerUser(user);
  await authenticate(user);
  return user;
}

test("ordinary create replays concurrent and canonically reordered requests", async () => {
  const user = await actor();
  const body = await createOrganizationRequestBody(user);
  const responses = await Promise.all([
    submitCreateOrganization(user, body),
    submitCreateOrganization(user, body),
  ]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  const committed = await responses[0]?.json();
  expect(await responses[1]?.json()).toEqual(committed);
  const { userId, ...rest } = body;
  const replay = await submitCreateOrganization(user, { ...rest, userId });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(committed);
  expect(
    await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, body.organizationId)),
  ).toHaveLength(1);
});

test("ordinary replay rejects another authenticated user and a different valid request", async () => {
  const user = await actor();
  const other = await actor();
  const body = await createOrganizationRequestBody(user);
  expect((await submitCreateOrganization(user, body)).status).toBe(200);
  expect((await submitCreateOrganization(other, body)).status).toBe(403);
  const changed = await createOrganizationRequestBody(user, {
    organizationId: body.organizationId,
    rootContainerId: body.rootContainerId,
  });
  expect((await submitCreateOrganization(user, changed)).status).toBe(409);
  const otherSigned = await createOrganizationRequestBody(other, {
    organizationId: body.organizationId,
    rootContainerId: body.rootContainerId,
  });
  expect((await submitCreateOrganization(other, otherSigned)).status).toBe(409);
});

test("ordinary replay validates the current signer before reading a stored success", async () => {
  const user = await actor();
  const body = await createOrganizationRequestBody(user);
  expect((await submitCreateOrganization(user, body)).status).toBe(200);
  await db
    .update(users)
    .set({
      signingPublicKey: bytesToBase64(
        generateSigningSeedAndKeyPair().signingPublicKey,
      ),
    })
    .where(eq(users.id, user.userId));
  try {
    expect((await submitCreateOrganization(user, body)).status).toBe(400);
  } finally {
    await db
      .update(users)
      .set({ signingPublicKey: bytesToBase64(user.signing.signingPublicKey) })
      .where(eq(users.id, user.userId));
  }
});

test("ordinary create refuses a registration organization without a replay binding", async () => {
  const user = await actor();
  const [registered] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  if (!registered?.organizationId)
    throw new Error("expected registered organization");
  const body = await createOrganizationRequestBody(user, {
    organizationId: registered.organizationId,
    rootContainerId: user.rootContainerId,
  });
  const [before] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, registered.organizationId));
  if (!before) throw new Error("expected registered organization row");
  expect(before.provisioningUserId).toBeNull();
  expect(before?.provisioningRequestSha256).toBeNull();
  expect(before?.provisioningResponse).toBeNull();
  const response = await submitCreateOrganization(user, body);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Stored organization provisioning attempt is inconsistent",
  });
  expect(
    await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, registered.organizationId)),
  ).toEqual([before]);
});

for (const state of ["deleting", "purged", "disabled", "removed"] as const) {
  test(`ordinary replay refuses an organization whose lifecycle is ${state}`, async () => {
    const user = await actor();
    const body = await createOrganizationRequestBody(user);
    expect((await submitCreateOrganization(user, body)).status).toBe(200);
    if (state === "deleting" || state === "purged") {
      await db
        .update(organizationBilling)
        .set({ status: state })
        .where(eq(organizationBilling.organizationId, body.organizationId));
    } else if (state === "disabled") {
      await db
        .update(organizationRosterEntries)
        .set({ status: "disabled" })
        .where(
          eq(organizationRosterEntries.organizationId, body.organizationId),
        );
    } else {
      await db
        .delete(organizationRosterEntries)
        .where(
          eq(organizationRosterEntries.organizationId, body.organizationId),
        );
    }
    const replay = await submitCreateOrganization(user, body);
    expect(replay.status).toBe(state === "purged" ? 410 : 409);
    expect(await replay.json()).toEqual(
      state === "purged"
        ? {
            code: "organization_creation_purged",
            error:
              "Organization creation was committed but the organization was purged",
          }
        : {
            error:
              "Organization is no longer available for provisioning replay",
          },
    );
  });
}

test("a missing organization cannot silently lose its provisioning receipt", async () => {
  const user = await actor();
  const body = await createOrganizationRequestBody(user);
  const created = await submitCreateOrganization(user, body);
  expect(created.status).toBe(200);
  const response = await created.json();
  if (!isCreateOrganizationResponse(response))
    throw new Error("Invalid response");
  await expect(
    db.transaction((tx) =>
      recordOrganizationCreationReplay(
        tx,
        { ...body, organizationId: crypto.randomUUID() },
        response,
      ),
    ),
  ).rejects.toThrow("Unable to persist organization provisioning response");
});

for (const binding of ["user", "hash"] as const) {
  test(`ordinary replay refuses an inconsistent stored ${binding} binding`, async () => {
    const user = await actor();
    const body = await createOrganizationRequestBody(user);
    expect((await submitCreateOrganization(user, body)).status).toBe(200);
    await db
      .update(organizations)
      .set(
        binding === "user"
          ? { provisioningUserId: crypto.randomUUID() }
          : { provisioningRequestSha256: "0".repeat(64) },
      )
      .where(eq(organizations.id, body.organizationId));
    expect((await submitCreateOrganization(user, body)).status).toBe(409);
  });
}

for (const field of ["organizationId", "rootContainerId", "userId"] as const) {
  test(`ordinary replay refuses a stored response naming another ${field}`, async () => {
    const user = await actor();
    const body = await createOrganizationRequestBody(user);
    const created = await submitCreateOrganization(user, body);
    const response = await created.json();
    if (!isCreateOrganizationResponse(response))
      throw new Error("Invalid response");
    await db
      .update(organizations)
      .set({
        provisioningResponse: { ...response, [field]: crypto.randomUUID() },
      })
      .where(eq(organizations.id, body.organizationId));
    const replay = await submitCreateOrganization(user, body);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({
      error: "Stored organization provisioning attempt is inconsistent",
    });
  });
}

test("committed create is discoverable on local billing and replays cleanly after newer writes", async () => {
  const user = await actor();
  const body = await createOrganizationRequestBody(user);
  const firstResponse = await submitCreateOrganization(user, body);
  expect(firstResponse.status).toBe(200);
  const first = await firstResponse.json();
  if (!isCreateOrganizationResponse(first)) {
    throw new Error("Expected committed create organization response");
  }
  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, first.organizationId));
  expect(billing?.status).toBe("local");

  const discovery = await requestSingleContainerParentLane({
    token: user.token,
  });
  expect(discovery.status).toBe(200);
  const page = await readContainerParentLanePage(discovery);
  const discoveredIds = page.items.map((container) => container.id);
  expect(discoveredIds).toContain(user.rootContainerId);
  expect(discoveredIds).toContain(first.rootContainerId);

  // Newer writes after activation survive an exact create replay.
  await runStartOrganizationTrialWorkflow(
    db,
    first.organizationId,
    user.userId,
  );
  const childId = await createPureApiChild(user, first.rootContainerId);
  const replay = await submitCreateOrganization(user, body);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(first);
  expect(
    await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, first.organizationId)),
  ).toHaveLength(1);
  const childProjection = await fetchContainerProjection(user, childId);
  expect(childProjection.kekState.containerId).toBe(childId);
});
