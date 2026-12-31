import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { isOrganizationReadModelResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import {
  loadOrganizationReadModelDelta,
  loadOrganizationReadModelSnapshot,
} from "../../../../test/helpers/organizations/organizationReadModel";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import { routeApp } from "../../../routeApp";
import { appendOrganizationReadModelChangeInTransaction } from "../../../workflows/organizations/readModel/readModelChanges";
import {
  decodeOrganizationReadModelCursor,
  encodeOrganizationReadModelCursor,
} from "../../../workflows/organizations/readModel/readModelCursor";

test("an ahead organization read-model cursor requests a reset snapshot", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const query = new URLSearchParams({
    cursor: encodeOrganizationReadModelCursor(organizationId, 99n),
  }).toString();
  const response = await routeApp.request(
    `/organizations/${organizationId}/read-model?${query}`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
  const body = await response.json();

  invariant(
    isOrganizationReadModelResponse(body),
    "expected organization read-model response",
  );
  expect(body.mode).toBe("snapshot");
});

test("an old organization read-model cursor replays only the lanes stamped after it", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const initial = await loadOrganizationReadModelSnapshot(
    actor,
    organizationId,
  );
  const initialCursor = decodeOrganizationReadModelCursor(
    initial.nextCursor,
    organizationId,
  );
  await db.transaction(async (tx) => {
    for (let index = 0; index < 3; index += 1) {
      await appendOrganizationReadModelChangeInTransaction(tx, {
        lanes: ["directory"],
        organizationId,
      });
    }
  });

  // No retention window exists: any cursor at or below the head is a delta.
  const replay = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    initial.nextCursor,
  );
  expect(Object.keys(replay.lanes)).toEqual(["directory"]);
  expect(
    decodeOrganizationReadModelCursor(replay.nextCursor, organizationId),
  ).toBe(initialCursor + 3n);

  const lastChange = await loadOrganizationReadModelDelta(
    actor,
    organizationId,
    encodeOrganizationReadModelCursor(organizationId, initialCursor + 2n),
  );
  expect(lastChange.lanes.directory).toEqual(replay.lanes.directory);
});
