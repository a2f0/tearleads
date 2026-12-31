import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { principalHistoryProgress } from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { runWithSaturatedPreparationQueue } from "../../../test/helpers/principals/compoundPolicyFixtures";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import {
  createPolicyTestGroup,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { clearStoredPolicySnapshotCache } from "../../../test/helpers/principals/principalSnapshotVerificationCache";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";

test("compound policy preparation saturation explicitly reports rollback", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const groupId = crypto.randomUUID();
  await createPolicyTestGroup(actor.userId, groupId);
  const groupPolicy = await signGroupPolicyForActor({
    actor,
    principalId: groupId,
  });
  let preparedPath = "";
  let preparedInit: RequestInit = {};
  await submitOrganizationGroupPolicyCommit({
    actor,
    organizationId,
    groupId,
    groupPolicy,
    request(path, init) {
      if (typeof init.body !== "string")
        throw new Error("Missing prepared body");
      preparedPath = path;
      preparedInit = init;
      return new Response(null, { status: 204 });
    },
  });
  const before = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!before) throw new Error("Expected organization head");
  await db
    .delete(principalHistoryProgress)
    .where(eq(principalHistoryProgress.principalId, organizationId));
  clearPrincipalPolicySignatureCaches();
  clearStoredPolicySnapshotCache();
  await runWithSaturatedPreparationQueue(before, async () => {
    const response = await routeApp.request(preparedPath, preparedInit);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "Principal history preparation is busy; retry later",
      code: "principal_history_preparation_unavailable",
      committed: false,
    });
    expect(
      await getCurrentPrincipalState("organization", organizationId, db),
    ).toEqual(before);
    expect(await getCurrentPrincipalState("group", groupId, db)).toBeNull();
  });
  const retried = await requestPreparedPrincipalPolicy(
    preparedPath,
    preparedInit,
  );
  expect(retried.status).toBe(200);
  expect(
    (await getCurrentPrincipalState("organization", organizationId, db))
      ?.version,
  ).toBe(before.version + 1);
  expect((await getCurrentPrincipalState("group", groupId, db))?.version).toBe(
    1,
  );
});
