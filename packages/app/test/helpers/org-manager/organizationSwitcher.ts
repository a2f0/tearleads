import { expect, mock } from "bun:test";
import {
  createDomainScope,
  type DomainScope,
  type SessionCreateOrganizationResult,
} from "@tearleads/client-sdk";
import { renderHook, waitFor } from "@testing-library/react";
import type { OrganizationWorkspace } from "../../../src/mini-apps/org-manager/organization/orgSwitcherTypes";
import { useLocalOrganizations } from "../../../src/mini-apps/org-manager/organization/useLocalOrganizations";
import { useOrgSwitcherController } from "../../../src/mini-apps/org-manager/organization/useOrgSwitcherController";

export const ORGANIZATION_A: OrganizationWorkspace = {
  name: "Acme",
  organizationId: "org-a",
  rootContainerId: "container-a",
};
export const ORGANIZATION_B: OrganizationWorkspace = {
  name: "Beta",
  organizationId: "org-b",
  rootContainerId: "container-b",
};
/** What provisioning Beta hands back. */
export const CREATED_ORGANIZATION: SessionCreateOrganizationResult = {
  containerId: ORGANIZATION_B.rootContainerId,
  organizationId: ORGANIZATION_B.organizationId,
};

/** The list hook with no organization active, reread under a new refresh key. */
export function renderLocalOrganizations(
  listLocalOrganizations: () => Promise<OrganizationWorkspace[]>,
) {
  const scopeKey = createDomainScope();
  const view = renderHook(
    ({ refreshKey }: { refreshKey: string }) =>
      useLocalOrganizations({
        activeOrganization: null,
        databaseReady: true,
        enabled: true,
        listLocalOrganizations,
        refreshKey,
        scopeKey,
      }),
    { initialProps: { refreshKey: "organization-index-a" } },
  );
  return {
    refresh: (refreshKey: string) => view.rerender({ refreshKey }),
    result: view.result,
  };
}

type ControllerInput = Parameters<typeof useOrgSwitcherController>[0];

interface SwitcherSession {
  databaseReady: boolean;
  interactionDisabled: boolean;
  operationScopeKey: string;
  scopeKey: DomainScope;
}

/** The switcher with Acme active, in a session that `update` changes. */
export function renderOrgSwitcher({
  activeOrganization = ORGANIZATION_A,
  session,
  ...actions
}: Pick<ControllerInput, "listLocalOrganizations"> &
  Partial<
    Pick<
      ControllerInput,
      "logError" | "provisionOrganization" | "setSessionContext"
    >
  > & {
    activeOrganization?: OrganizationWorkspace | null;
    session?: Partial<SwitcherSession>;
  }) {
  const stable = {
    activeContainerId: activeOrganization?.rootContainerId ?? null,
    activeOrganizationId: activeOrganization?.organizationId ?? null,
    enabled: true,
    logError: () => undefined,
    organizationIndexRefreshKey: "organization-index-a",
    provisionOrganization: mock(async () => null),
    setSessionContext: mock(() => {}),
    ...actions,
  };
  let current: SwitcherSession = {
    databaseReady: true,
    interactionDisabled: false,
    operationScopeKey: "session-a",
    scopeKey: createDomainScope(),
    ...session,
  };
  const view = renderHook(
    (props: SwitcherSession) =>
      useOrgSwitcherController({ ...stable, ...props }),
    { initialProps: current },
  );
  return {
    result: view.result,
    update: (next: Partial<SwitcherSession>) => {
      current = { ...current, ...next };
      view.rerender(current);
    },
  };
}

/** {@link renderOrgSwitcher}, once it has listed the organizations. */
export async function renderLoadedOrgSwitcher(
  input: Parameters<typeof renderOrgSwitcher>[0],
) {
  const view = renderOrgSwitcher(input);
  await waitFor(() =>
    expect(view.result.current.organizationsLoading).toBe(false),
  );
  return view;
}
