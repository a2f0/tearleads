import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, waitFor } from "@testing-library/react";
import {
  ORGANIZATION_A,
  ORGANIZATION_B,
  renderLocalOrganizations,
} from "../../../../test/helpers/org-manager/organizationSwitcher";

afterEach(() => cleanup());

test("reloads when the organization index refresh key changes", async () => {
  let organizations = [ORGANIZATION_A];
  const listLocalOrganizations = mock(async () => organizations);
  const view = renderLocalOrganizations(listLocalOrganizations);

  await waitFor(() => {
    expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
  });

  organizations = [ORGANIZATION_A, ORGANIZATION_B];
  view.refresh("organization-index-b");

  await waitFor(() => {
    expect(listLocalOrganizations).toHaveBeenCalledTimes(2);
    expect(view.result.current.organizations).toEqual([
      ORGANIZATION_A,
      ORGANIZATION_B,
    ]);
  });
});

test("refreshes a populated list without blinking the loading status", async () => {
  let organizations = [ORGANIZATION_A];
  const listLocalOrganizations = mock(async () => organizations);
  const view = renderLocalOrganizations(listLocalOrganizations);

  await waitFor(() => {
    expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
    expect(view.result.current.organizationsLoading).toBe(false);
  });

  organizations = [ORGANIZATION_A, ORGANIZATION_B];
  view.refresh("organization-index-b");

  // The list is already on screen, so a refresh-key change stays silent rather
  // than blinking "Loading organizations..." on every organization-profile
  // document emission.
  expect(view.result.current.organizationsLoading).toBe(false);

  await waitFor(() => {
    expect(view.result.current.organizations).toEqual([
      ORGANIZATION_A,
      ORGANIZATION_B,
    ]);
    expect(view.result.current.organizationsLoading).toBe(false);
  });
});

test("retries until a late organization profile name resolves", async () => {
  // A re-hydrated identity lists its organizations before their profile
  // documents finish syncing, so the first read has no name to show. Nothing
  // else re-triggers the read here (the refresh key never changes), so the hook
  // has to catch the name up on its own instead of leaving the switcher pinned
  // to the unnamed label for the rest of the session.
  let attempt = 0;
  const listLocalOrganizations = mock(async () => {
    attempt += 1;
    return attempt === 1
      ? [{ ...ORGANIZATION_A, name: null }]
      : [ORGANIZATION_A];
  });
  const view = renderLocalOrganizations(listLocalOrganizations);

  await waitFor(() => {
    expect(view.result.current.organizations).toEqual([
      { ...ORGANIZATION_A, name: null },
    ]);
  });
  await waitFor(
    () => {
      expect(view.result.current.organizations).toEqual([ORGANIZATION_A]);
    },
    { timeout: 1_500 },
  );
});
