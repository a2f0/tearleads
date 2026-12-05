import { afterEach, expect, mock, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  getOrCreateDomainSyncCoordinator,
  type RecoverySummary,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  EMPTY_RECOVERY_SUMMARY,
  useRecoverySummary,
} from "./useRecoverySummary";

afterEach(cleanup);

function summary(overrides: Partial<RecoverySummary> = {}): RecoverySummary {
  return {
    ...EMPTY_RECOVERY_SUMMARY,
    ...overrides,
  };
}

test("coalesces bursts of sync and document events into a single recovery summary read", async () => {
  const domainScope = createDomainScope();
  let reads = 0;
  const getRecoverySummary = mock(async () => {
    reads += 1;
    return summary({ orphanedDocumentCount: reads, totalCount: reads });
  });
  const documentQueries = {
    getRecoverySummary,
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  const { result } = renderHook(() =>
    useRecoverySummary({
      currentOrganizationId: "org-1",
      dbReady: true,
      documentQueries,
      domainScope,
      listLocalOrganizations: async () => [
        { name: "Personal", organizationId: "org-1", rootContainerId: "root" },
      ],
    }),
  );

  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(reads).toBe(1);
  expect(result.current.summary.totalCount).toBe(1);

  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  act(() => {
    for (let index = 0; index < 4; index += 1) {
      coordinator
        .registerLane(`burst-${index}`, { run: async () => undefined })
        .requestSync();
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(reads).toBe(2);
  expect(result.current.summary.totalCount).toBe(2);
});

test("drops stale out-of-order responses and resets when dbReady becomes false", async () => {
  const domainScope = createDomainScope();
  const resolvers: Array<(value: RecoverySummary) => void> = [];
  const documentQueries = {
    getRecoverySummary: () =>
      new Promise<RecoverySummary>((resolve) => {
        resolvers.push(resolve);
      }),
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  const { result, rerender } = renderHook(
    (props: { dbReady: boolean; revision: number }) =>
      useRecoverySummary({
        currentOrganizationId: "org-1",
        dbReady: props.dbReady,
        documentQueries,
        domainScope,
        revision: props.revision,
      }),
    { initialProps: { dbReady: true, revision: 0 } },
  );

  await waitFor(() => expect(resolvers).toHaveLength(1));
  rerender({ dbReady: true, revision: 1 });
  await waitFor(() => expect(resolvers).toHaveLength(2));

  // Newest response lands first, then stale older response resolves afterward.
  await act(async () => {
    resolvers[1]?.(summary({ detachedOrgItemCount: 3, totalCount: 3 }));
    resolvers[0]?.(summary({ orphanedDocumentCount: 99, totalCount: 99 }));
  });

  expect(result.current.loaded).toBe(true);
  expect(result.current.summary.totalCount).toBe(3);
  expect(result.current.summary.detachedOrgItemCount).toBe(3);

  rerender({ dbReady: false, revision: 1 });
  expect(result.current.loaded).toBe(false);
  expect(result.current.summary).toEqual(EMPTY_RECOVERY_SUMMARY);
});
