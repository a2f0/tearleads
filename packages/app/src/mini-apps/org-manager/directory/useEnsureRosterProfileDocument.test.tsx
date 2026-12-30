import { afterEach, expect, mock, test } from "bun:test";
import {
  type DomainScope,
  type OrganizationDirectory,
  type OrganizationDirectoryUser,
  type OrganizationUserDetail,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { Dispatch, SetStateAction } from "react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  createDirectoryFixture,
  createRosterUserFixture,
} from "../../../../test/helpers/org-manager/directoryFixtures";
import { useEnsureRosterProfileDocument } from "../hooks/useEnsureRosterProfileDocument";

type EnsureParams = Parameters<typeof useEnsureRosterProfileDocument>[0];

afterEach(() => cleanup());

const ROSTER_USER = createRosterUserFixture({
  profileDocumentId: null,
  userId: "roster-user",
});

const DIRECTORY = createDirectoryFixture({
  organizationId: "org-b",
  users: [ROSTER_USER],
});
const DOMAIN_SCOPE = {} as DomainScope;

function runtimeForOrganization(
  organizationId: string,
): EnsureParams["appData"] {
  return {
    auth: { organizationId },
    state: { containerId: `container-${organizationId}` },
  } as EnsureParams["appData"];
}

function applyStateUpdate<T>(update: SetStateAction<T>, current: T): T {
  return typeof update === "function"
    ? (update as (value: T) => T)(current)
    : update;
}

test("roster profile setup ignores an old organization result after switching", async () => {
  const orgAProfile = createDeferred<OrganizationDirectoryUser | null>();
  const orgBProfile = createDeferred<OrganizationDirectoryUser | null>();
  const pendingProfiles = [orgAProfile, orgBProfile];
  const ensureRosterProfileDocument = mock(() => {
    const pending = pendingProfiles.shift();
    if (!pending) {
      throw new Error("Unexpected profile setup request");
    }
    return pending.promise;
  });
  const directoryUpdates: Array<SetStateAction<OrganizationDirectory | null>> =
    [];
  const detailUpdates: Array<SetStateAction<OrganizationUserDetail | null>> =
    [];
  const setDirectory: Dispatch<SetStateAction<OrganizationDirectory | null>> = (
    update,
  ) => directoryUpdates.push(update);
  const setUserDetail: Dispatch<
    SetStateAction<OrganizationUserDetail | null>
  > = (update) => detailUpdates.push(update);
  const setError = mock((_update: SetStateAction<string | null>) => {});
  const setMutating = mock((_update: SetStateAction<boolean>) => {});
  const orgManagerActions = {
    ensureRosterProfileDocument,
  } as unknown as EnsureParams["orgManagerActions"];
  const selectedUserIdRef = { current: ROSTER_USER.userId };

  const view = renderHook(
    ({ organizationId }: { organizationId: string }) =>
      useEnsureRosterProfileDocument({
        appData: runtimeForOrganization(organizationId),
        canLoadAuthenticatedOrgData: true,
        canUpdateSelectedRosterEntry: true,
        domainScope: DOMAIN_SCOPE,
        orgManagerActions,
        scopeKey: organizationId,
        selectedRosterUser: ROSTER_USER,
        selectedUserIdRef,
        setDirectory,
        setError,
        setMutating,
        setUserDetail,
      }),
    { initialProps: { organizationId: "org-a" } },
  );

  await waitFor(() =>
    expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(1),
  );
  view.rerender({ organizationId: "org-b" });
  await waitFor(() =>
    expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(2),
  );

  await act(async () => {
    orgAProfile.resolve({
      ...ROSTER_USER,
      profileDocumentId: "org-a-profile-document",
    });
    await orgAProfile.promise;
  });
  expect(directoryUpdates).toEqual([]);
  expect(detailUpdates).toEqual([]);

  await act(async () => {
    orgBProfile.resolve({
      ...ROSTER_USER,
      profileDocumentId: "org-b-profile-document",
    });
    await orgBProfile.promise;
  });
  await waitFor(() => expect(directoryUpdates).toHaveLength(1));
  expect(detailUpdates).toHaveLength(1);

  const nextDirectory = applyStateUpdate(
    directoryUpdates[0] as SetStateAction<OrganizationDirectory | null>,
    DIRECTORY,
  );
  expect(nextDirectory?.users[0]?.profileDocumentId).toBe(
    "org-b-profile-document",
  );
  expect(setError).toHaveBeenCalledTimes(2);
  expect(setError).toHaveBeenNthCalledWith(1, null);
  expect(setError).toHaveBeenNthCalledWith(2, null);
  expect(setMutating).toHaveBeenLastCalledWith(false);
});

test("roster profile setup reuses pending work across a layout remount", async () => {
  const pendingProfile = createDeferred<OrganizationDirectoryUser | null>();
  const ensureRosterProfileDocument = mock(() => pendingProfile.promise);
  const orgManagerActions = {
    ensureRosterProfileDocument,
  } as unknown as EnsureParams["orgManagerActions"];
  const selectedUserIdRef = { current: ROSTER_USER.userId };
  const directoryUpdates: Array<SetStateAction<OrganizationDirectory | null>> =
    [];
  const common = {
    appData: runtimeForOrganization("org-a"),
    canLoadAuthenticatedOrgData: true,
    canUpdateSelectedRosterEntry: true,
    domainScope: DOMAIN_SCOPE,
    orgManagerActions,
    scopeKey: "org-a-ready",
    selectedRosterUser: ROSTER_USER,
    selectedUserIdRef,
    setError: mock((_update: SetStateAction<string | null>) => {}),
    setMutating: mock((_update: SetStateAction<boolean>) => {}),
    setUserDetail: mock(
      (_update: SetStateAction<OrganizationUserDetail | null>) => {},
    ),
  };

  const first = renderHook(() =>
    useEnsureRosterProfileDocument({
      ...common,
      setDirectory: mock(
        (_update: SetStateAction<OrganizationDirectory | null>) => {},
      ),
    }),
  );
  await waitFor(() =>
    expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(1),
  );
  first.unmount();

  renderHook(() =>
    useEnsureRosterProfileDocument({
      ...common,
      setDirectory: (update) => directoryUpdates.push(update),
    }),
  );
  await act(async () => {
    pendingProfile.resolve({
      ...ROSTER_USER,
      profileDocumentId: "shared-profile-document",
    });
    await pendingProfile.promise;
  });

  await waitFor(() => expect(directoryUpdates).toHaveLength(1));
  expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(1);
});

function renderEnsureHook(
  organizationId: string,
  orgManagerActions: EnsureParams["orgManagerActions"],
  overrides: Partial<EnsureParams> = {},
) {
  return renderHook(() =>
    useEnsureRosterProfileDocument({
      appData: runtimeForOrganization(organizationId),
      canLoadAuthenticatedOrgData: true,
      canUpdateSelectedRosterEntry: true,
      domainScope: {} as DomainScope,
      orgManagerActions,
      scopeKey: organizationId,
      selectedRosterUser: ROSTER_USER,
      selectedUserIdRef: { current: ROSTER_USER.userId },
      setDirectory: () => {},
      setError: () => {},
      setMutating: () => {},
      setUserDetail: () => {},
      ...overrides,
    }),
  );
}

test("roster profile setup asks for an identity link instead of trusting an observed pin", async () => {
  const ensureRosterProfileDocument = mock(async () => {
    throw new UnverifiedUserIdentityError(ROSTER_USER.userId);
  });
  const directoryUpdates: unknown[] = [];
  const setError = mock((_update: SetStateAction<string | null>) => {});
  renderEnsureHook(
    "org-unverified",
    {
      ensureRosterProfileDocument,
    } as unknown as EnsureParams["orgManagerActions"],
    {
      setDirectory: (update) => directoryUpdates.push(update),
      setError,
    },
  );

  await waitFor(() =>
    expect(setError).toHaveBeenLastCalledWith(
      "Verify this person's identity link to create their roster profile.",
    ),
  );
  expect(directoryUpdates).toEqual([]);
});

test("roster profile setup waits for late Roster Profiles listing and skips read-only members", async () => {
  const containerListeners = new Set<() => void>();
  let rosterContainer: {
    readonly effectiveAccessLevel?: "read" | "write" | "admin";
    readonly id: string;
  } | null = null;
  const ensureRosterProfileDocument = mock(async () => ({
    ...ROSTER_USER,
    profileDocumentId: "created-after-listing",
  }));
  const directoryUpdates: Array<SetStateAction<OrganizationDirectory | null>> =
    [];
  const setError = mock((_update: SetStateAction<string | null>) => {});
  const orgManagerActions = {
    ensureRosterProfileDocument,
    findRosterProfileContainer: async () => rosterContainer,
    subscribeToContainers: (listener: () => void) => {
      containerListeners.add(listener);
      return () => containerListeners.delete(listener);
    },
  } as unknown as EnsureParams["orgManagerActions"];

  renderEnsureHook("org-late", orgManagerActions, {
    setDirectory: (update) => directoryUpdates.push(update),
    setError,
  });

  // Container not listed yet: no premature creation or failure banner.
  await Promise.resolve();
  expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(0);
  expect(setError).toHaveBeenCalledTimes(0);

  // Read-only Roster Profiles (non-admin member): still skips creation cleanly.
  rosterContainer = { effectiveAccessLevel: "read", id: "roster-root" };
  act(() => {
    for (const listener of containerListeners) listener();
  });
  await Promise.resolve();
  expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(0);
  expect(setError).toHaveBeenCalledTimes(0);

  // Writable Roster Profiles (admin): creates and binds the roster profile.
  rosterContainer = { effectiveAccessLevel: "admin", id: "roster-root" };
  act(() => {
    for (const listener of containerListeners) listener();
  });
  await waitFor(() =>
    expect(ensureRosterProfileDocument).toHaveBeenCalledTimes(1),
  );
  await waitFor(() => expect(directoryUpdates).toHaveLength(1));
  expect(setError).toHaveBeenLastCalledWith(null);
});
