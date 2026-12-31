import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  type RecoverySummary,
} from "@tearleads/client-sdk";
import * as EngineDocumentQueries from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import {
  EMPTY_RECOVERY_SUMMARY,
  useRecoverySummary,
} from "./useRecoverySummary";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function summary(overrides: Partial<RecoverySummary> = {}): RecoverySummary {
  return {
    ...EMPTY_RECOVERY_SUMMARY,
    ...overrides,
  };
}

test("reloads recovery summary on engine sync-queues updates", async () => {
  const domainScope = createDomainScope();
  let reads = 0;
  const mockEngine = createMockEngineClient();
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(
      EngineDocumentQueries,
      "loadEngineRecoverySummary",
    ).mockImplementation(async () => {
      reads += 1;
      return summary({ orphanedDocumentCount: reads, totalCount: reads });
    }),
  );
  const documentQueries = {
    getRecoverySummary: mock(async () => EMPTY_RECOVERY_SUMMARY),
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  const { result } = renderHook(() =>
    useRecoverySummary({
      accessibleOrganizationIds: ["org-1"],
      currentOrganizationId: "org-1",
      dbReady: true,
      documentQueries,
      domainScope,
    }),
  );

  // While the full summary is read, the hook shows the part that the slice has.
  await waitFor(() => expect(result.current.summary.totalCount).toBe(1));
  expect(result.current.partial).toBe(false);
  expect(reads).toBe(1);

  await act(async () => {
    mockEngine.emitSlice("sync-queues");
  });

  await waitFor(() => expect(result.current.summary.totalCount).toBe(2));
  expect(reads).toBe(2);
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
