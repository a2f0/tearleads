import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import {
  loadOrganizationReadModelDelta,
  loadOrganizationReadModelSnapshot,
} from "../../../../test/helpers/organizations/organizationReadModel";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { appendOrganizationReadModelChangeInTransaction } from "../../../workflows/organizations/readModel/readModelChanges";

test("grants invalidations hydrate the whole organization lane", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const snapshot = await loadOrganizationReadModelSnapshot(
    actor,
    organizationId,
  );

  await db.transaction((tx) =>
    appendOrganizationReadModelChangeInTransaction(tx, {
      organizationId,
      lanes: ["grants"],
    }),
  );
  const delta = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    snapshot.nextCursor,
  );
  expect(delta.lanes).toEqual({ grants: snapshot.lanes.grants });
});
