import { afterEach, expect, mock, test } from "bun:test";
import {
  createDomainScope,
  type SessionContext,
  type SessionCreateOrganizationResult,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  CREATED_ORGANIZATION,
  ORGANIZATION_A,
  ORGANIZATION_B,
  renderLoadedOrgSwitcher,
  renderOrgSwitcher,
} from "../../../../test/helpers/org-manager/organizationSwitcher";
import { ORG_MANAGER_LABELS } from "../labels";
import type { OrganizationWorkspace } from "./orgSwitcherTypes";

afterEach(() => cleanup());

test("waits for SQLite readiness before listing organizations", async () => {
  const listLocalOrganizations = mock(async () => [ORGANIZATION_A]);
  const view = renderOrgSwitcher({
    session: { databaseReady: false },
    listLocalOrganizations,
  });

  expect(listLocalOrganizations).toHaveBeenCalledTimes(0);
  expect(view.result.current.organizations).toEqual([
    { ...ORGANIZATION_A, name: null },
  ]);
  expect(view.result.current.organizationsLoading).toBe(true);
  expect(view.result.current.interactionDisabled).toBe(true);

  view.update({
    databaseReady: true,
  });

  await waitFor(() => {
    expect(listLocalOrganizations).toHaveBeenCalledTimes(1);
    expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
    expect(view.result.current.organizationsLoading).toBe(false);
  });
});

test("retries while the active organization index catches up", async () => {
  let attempt = 0;
  const listLocalOrganizations = mock(async () => {
    attempt += 1;
    return attempt === 1 ? [] : [ORGANIZATION_A];
  });
  const view = renderOrgSwitcher({
    listLocalOrganizations,
  });

  expect(view.result.current.organizations).toEqual([
    { ...ORGANIZATION_A, name: null },
  ]);
  await waitFor(
    () => {
      expect(listLocalOrganizations).toHaveBeenCalledTimes(2);
      expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
    },
    { timeout: 1_500 },
  );
});

test("keeps the prior organization list when a retry fails", async () => {
  let shouldFail = false;
  const listLocalOrganizations = mock(async () => {
    if (shouldFail) {
      throw new Error("transient list failure");
    }
    return [ORGANIZATION_A];
  });
  const view = renderOrgSwitcher({ listLocalOrganizations });

  await waitFor(() => {
    expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
  });

  shouldFail = true;
  view.update({
    databaseReady: false,
  });
  expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
  view.update({
    databaseReady: true,
  });

  await waitFor(() => {
    expect(view.result.current.organizationsError).toBe(
      ORG_MANAGER_LABELS.failedLoadOrganizations,
    );
    expect(view.result.current.organizationsLoading).toBe(false);
  });
  expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
});

test("ignores a stale organization-list response", async () => {
  const first = createDeferred<OrganizationWorkspace[]>();
  const second = createDeferred<OrganizationWorkspace[]>();
  const responses = [first.promise, second.promise];
  const listLocalOrganizations = mock(() => {
    const response = responses.shift();
    if (!response) {
      throw new Error("Unexpected organization-list request");
    }
    return response;
  });
  const view = renderOrgSwitcher({ listLocalOrganizations });

  await waitFor(() => expect(listLocalOrganizations).toHaveBeenCalledTimes(1));
  view.update({
    databaseReady: false,
  });
  view.update({
    databaseReady: true,
  });
  await waitFor(() => expect(listLocalOrganizations).toHaveBeenCalledTimes(2));

  await act(async () => {
    second.resolve([ORGANIZATION_B]);
    await second.promise;
  });
  const organizationsWithActiveFallback = [
    ORGANIZATION_B,
    { ...ORGANIZATION_A, name: null },
  ];
  expect(view.result.current.organizations).toEqual(
    organizationsWithActiveFallback,
  );

  await act(async () => {
    first.resolve([ORGANIZATION_A]);
    await first.promise;
  });
  expect(view.result.current.organizations).toEqual(
    organizationsWithActiveFallback,
  );
});

test("drops an organization-list response from a previous database scope", async () => {
  const oldScopeResponse = createDeferred<OrganizationWorkspace[]>();
  const newScopeResponse = createDeferred<OrganizationWorkspace[]>();
  const responses = [oldScopeResponse.promise, newScopeResponse.promise];
  const listLocalOrganizations = mock(() => {
    const response = responses.shift();
    if (!response) {
      throw new Error("Unexpected organization-list request");
    }
    return response;
  });
  const view = renderOrgSwitcher({ listLocalOrganizations });
  await waitFor(() => expect(listLocalOrganizations).toHaveBeenCalledTimes(1));

  view.update({
    databaseReady: true,
    scopeKey: createDomainScope(),
  });
  await waitFor(() => expect(listLocalOrganizations).toHaveBeenCalledTimes(2));

  await act(async () => {
    oldScopeResponse.resolve([ORGANIZATION_B]);
    await oldScopeResponse.promise;
  });
  expect(view.result.current.organizations).toEqual([
    { ...ORGANIZATION_A, name: null },
  ]);

  await act(async () => {
    newScopeResponse.resolve([ORGANIZATION_A]);
    await newScopeResponse.promise;
  });
  expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
});

test("keeps the create dialog open when provisioning returns null", async () => {
  const provisionOrganization = mock(async () => null);
  const setSessionContext = mock((_context: SessionContext) => {});
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations: mock(async () => [ORGANIZATION_A]),
    provisionOrganization,
    setSessionContext,
  });

  act(() => view.result.current.openCreateOrganizationDialog());
  await act(async () => {
    await view.result.current.createOrganization("Beta");
  });

  expect(provisionOrganization).toHaveBeenCalledTimes(1);
  expect(setSessionContext).toHaveBeenCalledTimes(0);
  expect(view.result.current.createOrganizationError).toBe(
    ORG_MANAGER_LABELS.failedCreateOrganization,
  );
  expect(view.result.current.isCreateOrganizationDialogOpen).toBe(true);
});

test("reports a thrown provisioning failure and keeps the dialog open", async () => {
  const failure = new Error("provision failed");
  const logged: [string | Error, unknown][] = [];
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations: mock(async () => [ORGANIZATION_A]),
    logError: (message, cause) => void logged.push([message, cause]),
    provisionOrganization: mock(() => Promise.reject(failure)),
  });

  act(() => view.result.current.openCreateOrganizationDialog());
  await act(async () => {
    await view.result.current.createOrganization("Beta");
  });

  // The original Error reaches diagnostics; the dialog stays open to retry.
  expect(logged).toEqual([["Failed to create organization", failure]]);
  expect(view.result.current.isCreateOrganizationDialogOpen).toBe(true);
});

test("selects and retains a created organization when list reconciliation fails", async () => {
  let listAttempt = 0;
  const listLocalOrganizations = mock(async () => {
    listAttempt += 1;
    if (listAttempt > 1) {
      throw new Error("reconciliation failed");
    }
    return [ORGANIZATION_A];
  });
  const provisionOrganization = mock(async () => CREATED_ORGANIZATION);
  const setSessionContext = mock((_context: SessionContext) => {});
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations,
    provisionOrganization,
    setSessionContext,
  });

  act(() => view.result.current.openCreateOrganizationDialog());
  await act(async () => {
    await view.result.current.createOrganization("  Beta  ");
  });

  expect(setSessionContext).toHaveBeenCalledWith({
    containerId: ORGANIZATION_B.rootContainerId,
    organizationId: ORGANIZATION_B.organizationId,
  });
  expect(view.result.current.organizations).toEqual([
    ORGANIZATION_A,
    ORGANIZATION_B,
  ]);
  expect(view.result.current.organizationsError).toBe(
    ORG_MANAGER_LABELS.failedLoadOrganizations,
  );
  expect(view.result.current.createOrganizationError).toBeNull();
  expect(view.result.current.isCreateOrganizationDialogOpen).toBe(false);
});

test("retains a created organization until the local index observes it", async () => {
  const listLocalOrganizations = mock(async () => [ORGANIZATION_A]);
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations,
    provisionOrganization: mock(async () => CREATED_ORGANIZATION),
  });

  await act(async () => {
    await view.result.current.createOrganization("Beta");
  });

  expect(listLocalOrganizations).toHaveBeenCalledTimes(2);
  expect(view.result.current.organizations).toEqual([
    ORGANIZATION_A,
    ORGANIZATION_B,
  ]);
  expect(view.result.current.organizationsError).toBeNull();
});

test("guards duplicate create submissions", async () => {
  const provisioned = createDeferred<SessionCreateOrganizationResult | null>();
  const provisionOrganization = mock(() => provisioned.promise);
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations: mock(async () => [ORGANIZATION_A, ORGANIZATION_B]),
    provisionOrganization,
  });

  let firstCreate: Promise<void> | undefined;
  let duplicateCreate: Promise<void> | undefined;
  act(() => {
    firstCreate = view.result.current.createOrganization("Beta");
    duplicateCreate = view.result.current.createOrganization("Beta");
  });
  await duplicateCreate;
  // Provisioning starts once the busy state has painted.
  await waitFor(() => expect(provisionOrganization).toHaveBeenCalledTimes(1));

  await act(async () => {
    provisioned.resolve(CREATED_ORGANIZATION);
    await firstCreate;
  });
});

test("blocks organization selection while creation is pending", async () => {
  const provisioned = createDeferred<SessionCreateOrganizationResult | null>();
  const setSessionContext = mock((_context: SessionContext) => {});
  const view = await renderLoadedOrgSwitcher({
    listLocalOrganizations: mock(async () => [ORGANIZATION_A, ORGANIZATION_B]),
    provisionOrganization: mock(() => provisioned.promise),
    setSessionContext,
  });

  let create: Promise<void> | undefined;
  act(() => {
    create = view.result.current.createOrganization("Beta");
  });
  await waitFor(() => {
    expect(view.result.current.creating).toBe(true);
    expect(view.result.current.interactionDisabled).toBe(true);
  });

  act(() =>
    view.result.current.selectOrganization(ORGANIZATION_B.organizationId),
  );
  expect(setSessionContext).toHaveBeenCalledTimes(0);

  await act(async () => {
    provisioned.resolve(CREATED_ORGANIZATION);
    await create;
  });
  expect(setSessionContext).toHaveBeenCalledTimes(1);
});

test("blocks create and selection while interaction is unavailable", async () => {
  const provisionOrganization = mock(async () => CREATED_ORGANIZATION);
  const setSessionContext = mock((_context: SessionContext) => {});
  const listLocalOrganizations = mock(async () => [
    ORGANIZATION_A,
    ORGANIZATION_B,
  ]);
  const view = renderOrgSwitcher({
    session: { databaseReady: false },
    listLocalOrganizations,
    provisionOrganization,
    setSessionContext,
  });

  act(() => {
    view.result.current.openCreateOrganizationDialog();
    view.result.current.selectOrganization(ORGANIZATION_B.organizationId);
  });
  await act(async () => {
    await view.result.current.createOrganization("Beta");
  });
  expect(listLocalOrganizations).toHaveBeenCalledTimes(0);
  expect(provisionOrganization).toHaveBeenCalledTimes(0);
  expect(setSessionContext).toHaveBeenCalledTimes(0);
  expect(view.result.current.isCreateOrganizationDialogOpen).toBe(false);

  view.update({
    databaseReady: true,
    interactionDisabled: true,
  });
  await waitFor(() => expect(listLocalOrganizations).toHaveBeenCalledTimes(1));
  act(() => {
    view.result.current.openCreateOrganizationDialog();
    view.result.current.selectOrganization(ORGANIZATION_B.organizationId);
  });
  await act(async () => {
    await view.result.current.createOrganization("Beta");
  });
  expect(provisionOrganization).toHaveBeenCalledTimes(0);
  expect(setSessionContext).toHaveBeenCalledTimes(0);
  expect(view.result.current.isCreateOrganizationDialogOpen).toBe(false);
});

test("allows an authenticated session with no active org to recover by selecting one", async () => {
  const setSessionContext = mock((_context: SessionContext) => {});
  const view = await renderLoadedOrgSwitcher({
    activeOrganization: null,
    listLocalOrganizations: mock(async () => [ORGANIZATION_A]),
    setSessionContext,
  });

  act(() =>
    view.result.current.selectOrganization(ORGANIZATION_A.organizationId),
  );

  expect(setSessionContext).toHaveBeenCalledWith({
    containerId: ORGANIZATION_A.rootContainerId,
    organizationId: ORGANIZATION_A.organizationId,
  });
});
