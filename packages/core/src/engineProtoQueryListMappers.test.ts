import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mapPendingWritesResponse } from "./engineProtoQueryListMappers";
import { ListPendingWritesResponseSchema } from "./generated/tearleads/engine/v1/queries_pb";

test("waiting writes keep their organization and their last attempt", () => {
  const intent = { lane: "document.placement", syncStatus: "pending" };
  const { localIntents, pendingAttachments, queuedUpdates } =
    mapPendingWritesResponse(
      create(ListPendingWritesResponseSchema, {
        intentOrganizationIds: { tried: "org-1" },
        localIntents: [
          { ...intent, id: "tried", lastAttemptedAt: "tried-at" },
          { ...intent, id: "new" },
        ],
        pendingAttachments: [{ organizationId: "org-1" }, {}],
        queuedUpdates: [
          { organizationId: "org-1", syncFailureAttemptedAt: "failed-at" },
          {},
        ],
      }),
    );
  expect(localIntents).toMatchObject([
    { lastAttemptedAt: "tried-at", organizationId: "org-1" },
    { lastAttemptedAt: null, organizationId: null },
  ]);
  expect(pendingAttachments).toMatchObject([
    { organizationId: "org-1" },
    { organizationId: null },
  ]);
  expect(queuedUpdates).toMatchObject([
    { organizationId: "org-1", syncFailureAttemptedAt: "failed-at" },
    { organizationId: null, syncFailureAttemptedAt: null },
  ]);
});
