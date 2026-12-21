import { afterEach, expect, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  type PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { usePendingWriteCount } from "./usePendingWriteCount";

afterEach(cleanup);

// A stub exercising only the one method the hook calls; the real coordinator /
// persisted-document subscriptions are harmless in-memory registrations keyed by
// the domain scope, so no SDK mocking is needed. Each test takes a fresh scope,
// since the write-queue store is shared per scope.
function queriesWithCount(count: number): ContainerDocumentQueries {
  const item: PendingWriteQueueItem = {
    category: null,
    containerId: null,
    createdAt: null,
    localId: "local",
    name: null,
    namespace: null,
    objectKind: "document",
    operations: [
      {
        byteLength: 0,
        category: null,
        count,
        createdAt: null,
        kind: "update",
        lastAttemptedAt: null,
        lastError: null,
        refusalCode: null,
        status: "pending",
        targetContainerId: null,
        updatedAt: null,
      },
    ],
    organizationId: null,
    primaryRefusalCode: null,
    remoteId: null,
    status: "pending",
    updatedAt: null,
  };
  return {
    listPendingWrites: async () => (count > 0 ? [item] : []),
  } as unknown as ContainerDocumentQueries;
}

test("stays in the loading state until the db is ready", () => {
  const queries = queriesWithCount(2);
  const scope = createDomainScope();
  const { result } = renderHook(() =>
    usePendingWriteCount(queries, scope, false),
  );
  expect(result.current).toEqual({
    blockedCount: 0,
    loaded: false,
    count: 0,
    failedCount: 0,
    firstError: null,
    heldPlaceCount: 0,
    organizationIds: [],
    readError: null,
    twoFactorRequiredCount: 0,
  });
});

test("populates the count once the first read resolves", async () => {
  const queries = queriesWithCount(2);
  const scope = createDomainScope();
  const { result } = renderHook(() =>
    usePendingWriteCount(queries, scope, true),
  );

  expect(result.current.loaded).toBe(false);
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.count).toBe(2);
});

test("resets to loading when the db goes not-ready", async () => {
  const queries = queriesWithCount(3);
  const scope = createDomainScope();
  const { result, rerender } = renderHook(
    ({ ready }: { ready: boolean }) =>
      usePendingWriteCount(queries, scope, ready),
    { initialProps: { ready: true } },
  );

  await waitFor(() => expect(result.current.loaded).toBe(true));
  rerender({ ready: false });
  expect(result.current).toEqual({
    blockedCount: 0,
    loaded: false,
    count: 0,
    failedCount: 0,
    firstError: null,
    heldPlaceCount: 0,
    organizationIds: [],
    readError: null,
    twoFactorRequiredCount: 0,
  });
});

test("reports a failed read instead of loading forever", async () => {
  const queries = {
    listPendingWrites: async () => {
      throw new Error("Local database schema is obsolete");
    },
  } as unknown as ContainerDocumentQueries;
  const scope = createDomainScope();
  const { result } = renderHook(() =>
    usePendingWriteCount(queries, scope, true),
  );

  await waitFor(() =>
    expect(result.current.readError).toBe("Local database schema is obsolete"),
  );
  expect(result.current.loaded).toBe(false);
});
