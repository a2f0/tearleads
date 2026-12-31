import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainScope,
  type LocalOrganizationSummary,
  type OrganizationMembership,
} from "@tearleads/client-sdk";
import * as EngineOrgQueries from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import { isDetachedOrganizationId } from "../../stores/explorer/orphanedDocuments";
import * as UseIdentityEngineClient from "../engine/useIdentityEngineClient";
import { recordScopeOrganizationMemberships } from "./scopeOrganizationMemberships";
import * as TearleadsProvider from "./TearleadsProvider";
import { useAccessibleOrganizationIds } from "./useAccessibleOrganizationIds";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  cleanup();
  jest.useRealTimers();
});

function membership(organizationId: string): OrganizationMembership {
  return {
    isPersonalOrganizationOwner: organizationId === "org-personal",
    leaveRequestedAt: null,
    organizationId,
    syncPaused: false,
  };
}

function setupScope(params: {
  currentOrganizationId?: string | null;
  defaultOrganizationId?: string | null;
  domainScope?: DomainScope;
  listLocalOrganizations?: () => Promise<LocalOrganizationSummary[]>;
}) {
  const domainScope = params.domainScope ?? createDomainScope();
  const listeners = new Set<
    (memberships: readonly OrganizationMembership[]) => void
  >();
  const listLocalOrganizations =
    params.listLocalOrganizations ?? mock(async () => []);
  const mockEngine = createMockEngineClient();

  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(EngineOrgQueries, "listEngineLocalOrganizations").mockImplementation(
      () => listLocalOrganizations(),
    ),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      organizations: {
        listLocalOrganizations,
        memberships: {
          subscribeToMemberships: (
            listener: (memberships: readonly OrganizationMembership[]) => void,
          ) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
  spies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: {
        defaultOrganizationId: params.defaultOrganizationId ?? "org-personal",
        organizationId: params.currentOrganizationId ?? "org-personal",
        userId: "user-1",
      },
      infra: { dbStatus: "ready" },
      state: { domainScope },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
  );

  return {
    domainScope,
    emitMemberships: (list: readonly OrganizationMembership[]) => {
      for (const listener of [...listeners]) listener(list);
    },
    listLocalOrganizations,
    mockEngine,
  };
}

test("server memberships classify a revoked organization as detached even when local containers remain on disk", async () => {
  const localOrgs: LocalOrganizationSummary[] = [
    { name: "Personal", organizationId: "org-personal", rootContainerId: "r1" },
    { name: "Revoked", organizationId: "org-revoked", rootContainerId: "r2" },
  ];
  const ctx = setupScope({
    listLocalOrganizations: mock(async () => localOrgs),
  });
  recordScopeOrganizationMemberships(ctx.domainScope, [
    membership("org-personal"),
  ]);

  const { result } = renderHook(() => useAccessibleOrganizationIds());

  expect(result.current).toEqual(["org-personal"]);
  expect(isDetachedOrganizationId("org-revoked", result.current)).toBe(true);
  expect(isDetachedOrganizationId("org-personal", result.current)).toBe(false);
  // Server memberships are authoritative, so no local container scan is needed.
  expect(ctx.listLocalOrganizations).not.toHaveBeenCalled();
});

test("removing a membership updates accessibleOrganizationIds immediately", async () => {
  const ctx = setupScope({
    listLocalOrganizations: mock(async () => [
      {
        name: "Personal",
        organizationId: "org-personal",
        rootContainerId: "r1",
      },
      { name: "Team", organizationId: "org-team", rootContainerId: "r2" },
    ]),
  });
  const { result } = renderHook(() => useAccessibleOrganizationIds());

  await waitFor(() =>
    expect(result.current).toEqual(["org-personal", "org-team"]),
  );

  act(() => {
    ctx.emitMemberships([membership("org-personal")]);
  });

  expect(result.current).toEqual(["org-personal"]);
  expect(isDetachedOrganizationId("org-team", result.current)).toBe(true);
});

test("offline fallback includes only workspace roots, coalesces sync bursts, and drops stale responses", async () => {
  jest.useFakeTimers();
  const resolvers: Array<(value: LocalOrganizationSummary[]) => void> = [];
  const ctx = setupScope({
    listLocalOrganizations: () =>
      new Promise<LocalOrganizationSummary[]>((resolve) => {
        resolvers.push(resolve);
      }),
  });
  const { result } = renderHook(() => useAccessibleOrganizationIds());

  // Fails closed (`undefined`) while neither server memberships nor offline
  // roots have resolved yet, preventing a flash of sibling orgs as detached.
  expect(result.current).toBeUndefined();
  expect(resolvers).toHaveLength(1);

  // Trigger a rapid burst of engine slice updates; they must coalesce
  // into a single follow-up read.
  act(() => {
    for (let index = 0; index < 4; index += 1) {
      ctx.mockEngine.emitSlice("org-manager");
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
