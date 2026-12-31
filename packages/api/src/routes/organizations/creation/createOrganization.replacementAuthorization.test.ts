import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import {
  createPurgedOrganizationActor,
  expectOrganizationProvisioningRolledBack,
  signReplacementAuthorizationProof,
} from "../../../../test/helpers/organizations/provisioningFixtures";
import { runStartOrganizationTrialWorkflow } from "../../../workflows/billing/organizationBilling";

async function purgedActorWithRequest() {
  const { oldOrganizationId, user } = await createPurgedOrganizationActor();
  const request = await createOrganizationRequestBody(user, {
    replacesOrganizationId: oldOrganizationId,
  });
  const proof = request.replacementAuthorization;
  if (!proof) throw new Error("Expected replacement proof");
  return { oldOrganizationId, proof, request, user };
}

for (const field of [
  "replacesOrganizationId",
  "organizationId",
  "rootContainerId",
  "userId",
  "organizationStateHash",
  "adminGroupId",
  "adminGroupStateHash",
  "memberGroupId",
  "memberGroupStateHash",
  "rootMetadataDocumentId",
  "rootManifestHash",
] as const) {
  test(`replacement provisioning rejects a signed authorization with a different ${field}`, async () => {
    const { proof, request, user } = await purgedActorWithRequest();
    const changed = signReplacementAuthorizationProof(
      {
        ...proof,
        [field]: field.endsWith("Hash") ? "e".repeat(64) : crypto.randomUUID(),
      },
      user.signing.signingPrivateKey,
    );
    const response = await submitCreateOrganization(user, {
      ...request,
      replacementAuthorization: changed,
    });
    expect(response.status).toBe(400);
    await expectOrganizationProvisioningRolledBack({
      organizationId: request.organizationId,
    });
  });
}

test.each(["missing", "wrong signer"] as const)(
  "replacement provisioning rejects %s authorization",
  async (attack) => {
    const { proof, request, user } = await purgedActorWithRequest();
    const { replacementAuthorization: _authorization, ...unsignedRequest } =
      request;
    const response = await submitCreateOrganization(user, {
      ...unsignedRequest,
      ...(attack === "missing"
        ? {}
        : {
            replacementAuthorization: signReplacementAuthorizationProof(
              proof,
              generateSigningSeedAndKeyPair().signingPrivateKey,
            ),
          }),
    });
    expect(response.status).toBe(400);
    await expectOrganizationProvisioningRolledBack({
      organizationId: request.organizationId,
    });
  },
);

test.each(["replay", "finalization"] as const)(
  "replacement %s rechecks the signed authorization",
  async (stage) => {
    const { oldOrganizationId, proof, request, user } =
      await purgedActorWithRequest();
    expect((await submitCreateOrganization(user, request)).status).toBe(200);
    if (stage === "finalization")
      await runStartOrganizationTrialWorkflow(
        db,
        request.organizationId,
        user.userId,
      );
    const changed = signReplacementAuthorizationProof(
      { ...proof, rootManifestHash: "e".repeat(64) },
      user.signing.signingPrivateKey,
    );
    const response = await submitCreateOrganization(user, {
      ...request,
      ...(stage === "finalization" ? { finalizeReplacement: true } : {}),
      replacementAuthorization: changed,
    });
    expect(response.status).toBe(400);
    const [stored] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.userId));
    expect(stored?.defaultOrganizationId).toBe(oldOrganizationId);
  },
);

test("ordinary creation refuses replacement intent and returns a null authorization", async () => {
  const { request, user } = await purgedActorWithRequest();
  const { replacesOrganizationId: _replaced, ...withProof } = request;
  expect((await submitCreateOrganization(user, withProof)).status).toBe(400);
  const { replacementAuthorization: _proof, ...ordinary } = withProof;
  const response = await submitCreateOrganization(user, ordinary);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    replacementAuthorization: null,
  });
});
