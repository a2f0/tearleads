import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  buildListPendingWritesRequest,
  mapPendingWritesResponse,
} from "./engineProtoQueryListMappers";
import { ListPendingWritesResponseSchema } from "./generated/tearleads/engine/v1/queries_pb";

const intent = { lane: "document.placement", syncStatus: "pending" };

test("waiting writes keep their organization and their last attempt", () => {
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

test("only who asks for it learns what has to leave a folder", () => {
  expect(buildListPendingWritesRequest()).toEqual({ withLeavers: false });
  expect(
    buildListPendingWritesRequest({ limit: 5, withLeavers: true }),
  ).toEqual({ limit: 5, withLeavers: true });
});

test("a folder that is kept back says what has to leave it", () => {
  const { leaversError, localIntents } = mapPendingWritesResponse(
    create(ListPendingWritesResponseSchema, {
      intentLeavers: {
        named: { isFolder: true, name: "Budget", others: 2n },
        unnamed: {},
      },
      localIntents: ["named", "unnamed", "free"].map((id) => ({
        ...intent,
        id,
      })),
    }),
  );
  expect(leaversError).toBeNull();
  expect(localIntents.map(({ leaver }) => leaver)).toEqual([
    { isFolder: true, name: "Budget", others: 2 },
    { isFolder: false, name: null, others: 0 },
    null,
  ]);

  const failed = mapPendingWritesResponse(
    create(ListPendingWritesResponseSchema, {
      leaversError: "sqlite: missing table",
    }),
  );
  expect(failed.leaversError).toBe("sqlite: missing table");
});

test("a waiting write says how its last try ended, if one failed", () => {
  const lastTry = { error: "HTTP 500", failedAt: "failed-at" };
  const mapped = mapPendingWritesResponse(
    create(ListPendingWritesResponseSchema, {
      intentLastTries: { failed: lastTry },
      localIntents: [
        { ...intent, id: "failed" },
        { ...intent, id: "new" },
      ],
      pendingAttachments: [{ lastTry }, {}],
      queuedUpdates: [{ lastTry }, {}],
    }),
  );
  const expected = [{ lastTry }, { lastTry: null }];
  expect(mapped.localIntents).toMatchObject(expected);
  expect(mapped.pendingAttachments).toMatchObject(expected);
  expect(mapped.queuedUpdates).toMatchObject(expected);
});
