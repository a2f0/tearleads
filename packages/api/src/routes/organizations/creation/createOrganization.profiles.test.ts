import { expect, test } from "bun:test";
import { isProvisionedDocumentRequest } from "@tearleads/validators/request";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import {
  expectOrganizationProvisioningRolledBack,
  provisionedDocumentObjectId,
} from "../../../../test/helpers/organizations/provisioningFixtures";
import { makeProvisionedDocumentSeedDependencyBearing } from "../../../../test/helpers/provisionedSystemContainer";
import { registeredUser } from "../../../../test/helpers/registerUser";

test("POST /organizations rejects a signed dependency-bearing profile seed and rolls back", async () => {
  const user = await registeredUser();
  const body = await createOrganizationRequestBody(user, {
    includeOrganizationProfileDocument: true,
    includeRosterProfileDocument: true,
  });
  const profile = body.initialOrganizationProfileDocument;
  invariant(
    isProvisionedDocumentRequest(profile),
    "expected initial organization profile",
  );
  await makeProvisionedDocumentSeedDependencyBearing(
    profile,
    user.signing.signingPrivateKey,
  );

  const response = await submitCreateOrganization(user, body);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error:
      "Provisioned document initial update must start from an empty version vector",
  });

  await expectOrganizationProvisioningRolledBack({
    documentId: provisionedDocumentObjectId(profile),
    organizationId: body.organizationId,
  });
});
