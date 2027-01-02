import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import type {
  EngineClient,
  EngineSliceId,
  LocalOrganizationSummary,
} from "@tearleads/client-sdk";
import * as EngineOrgQueries from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import { isDetachedOrganizationId } from "../../stores/explorer/orphanedDocuments";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import * as TearleadsProvider from "./TearleadsProvider";
import { useAccessibleOrganizationIds } from "./useAccessibleOrganizationIds";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
  jest.useRealTimers();
});

function setupScope(params: {
  currentOrganizationId?: string | null;
  defaultOrganizationId?: string | null;
  listLocalOrganizations?: () => Promise<LocalOrganizationSummary[]>;
}) {
  let listLocalOrganizations =
    params.listLocalOrganizations ?? mock(async () => []);
  const mockEngine = createMockEngineClient();
  const notices = new Set<(slices: ReadonlyArray<EngineSliceId>) => void>();
  const client: EngineClient = {
    ...mockEngine.client,
    onSlicesInvalidated: (listener) => {
      notices.add(listener);
      return () => notices.delete(listener);
    },
  };

  const engineClient = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  spies.push(
    engineClient,
    spyOn(EngineOrgQueries, "listEngineLocalOrganizations").mockImplementation(
      () => listLocalOrganizations(),
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: {
        defaultOrganizationId: params.defaultOrganizationId ?? "org-personal",
        organizationId: params.currentOrganizationId ?? "org-personal",
        userId: "user-1",
      },
      infra: { dbStatus: "ready" },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
  );

  return {
    /** The app opens another engine, which lists its own organizations. */
    swapEngine: (list: () => Promise<LocalOrganizationSummary[]>) => {
      listLocalOrganizations = list;
      engineClient.mockReturnValue({ ...client });
    },
    /** The engine reports the change of folders that a sync made. */
    reportFolderChange: () => {
      for (const notify of notices) notify(["explorer", "sync-queues"]);
    },
  };
}

test("an organization whose root left the device counts as detached", async () => {
  jest.useFakeTimers();
  const personal = {
    name: "Personal",
    organizationId: "org-personal",
    rootContainerId: "r1",
  };
  let organizations: LocalOrganizationSummary[] = [
    personal,
    { name: "Team", organizationId: "org-team", rootContainerId: "r2" },
  ];
  const ctx = setupScope({ listLocalOrganizations: async () => organizations });
  const { result } = renderHook(() => useAccessibleOrganizationIds());
  await act(async () => undefined);
  expect(result.current).toEqual(["org-personal", "org-team"]);

  organizations = [personal];
  await act(async () => {
    ctx.reportFolderChange();
    jest.advanceTimersByTime(500);
  });
  expect(result.current).toEqual(["org-personal"]);
  expect(isDetachedOrganizationId("org-team", result.current)).toBe(true);
});

test("another engine's organizations do not stay until the new one answers", async () => {
  const first = setupScope({
    listLocalOrganizations: async () => [
      { name: "Team", organizationId: "org-team", rootContainerId: "r2" },
    ],
  });
  const returned: Array<ReadonlyArray<string> | undefined> = [];
  const { result, rerender } = renderHook(() => {
    const ids = useAccessibleOrganizationIds();
    returned.push(ids);
    return ids;
  });
  await waitFor(() =>
    expect(result.current).toEqual(["org-personal", "org-team"]),
  );

  first.swapEngine(() => new Promise(() => undefined));
  returned.length = 0;
  rerender();
  expect(new Set(returned)).toEqual(new Set([undefined]));
});

test("includes only workspace roots, coalesces sync bursts, and drops stale responses", async () => {
  jest.useFakeTimers();
  const resolvers: Array<(value: LocalOrganizationSummary[]) => void> = [];
  const ctx = setupScope({
    listLocalOrganizations: () =>
      new Promise<LocalOrganizationSummary[]>((resolve) => {
        resolvers.push(resolve);
      }),
  });
  const { result } = renderHook(() => useAccessibleOrganizationIds());

  // Fails closed (`undefined`) until the roots are read, preventing a flash
  // of sibling orgs as detached.
  expect(result.current).toBeUndefined();
  expect(resolvers).toHaveLength(1);

  // Trigger a rapid burst of engine slice updates; they must coalesce
  // into a single follow-up read.
  act(() => {
    for (let index = 0; index < 4; index += 1) {
      ctx.reportFolderChange();
    }
  });
  act(() => {
    jest.advanceTimersByTime(500);
  });
  expect(resolvers).toHaveLength(2);

  // Newer response arrives first (excluding dangling non-root org), then stale
  // first response resolves later and must be ignored.
  await act(async () => {
    resolvers[1]?.([
      {
        name: "Personal",
        organizationId: "org-personal",
        rootContainerId: "r1",
      },
      {
        name: "Dangling Orphan Org",
        organizationId: "org-dangling",
        rootContainerId: null,
      },
    ]);
    resolvers[0]?.([
      {
        name: "Personal",
        organizationId: "org-personal",
        rootContainerId: "r1",
      },
      {
        name: "Stale Workspace",
        organizationId: "org-stale",
        rootContainerId: "r-stale",
      },
    ]);
  });

  expect(result.current).toEqual(["org-personal"]);
  expect(isDetachedOrganizationId("org-dangling", result.current)).toBe(true);
  expect(isDetachedOrganizationId("org-stale", result.current)).toBe(true);
});
