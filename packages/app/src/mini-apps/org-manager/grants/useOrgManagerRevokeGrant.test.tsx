import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type OrganizationContainerGrant,
  type OrganizationContainerGrants,
  type OrganizationGroupContainers,
  type OrganizationGroupSummary,
  type OrganizationUserDetail,
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "@tearleads/client-sdk";
import {
  EngineLostError,
  EngineRemoteWorkflowError,
  WorkflowTimeoutError,
} from "@tearleads/client-sdk/engine-workflows";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { type PropsWithChildren, type SetStateAction, useState } from "react";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import type { AppDiagnostics } from "../../../host/AppDiagnostics";
import * as identityLinks from "../../../providers/identity-links/useIdentityLinks";
import { LogProvider } from "../../../providers/logging/LogProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { useOrgManagerMutations } from "../hooks/useOrgManagerMutations";
import { useOrgManagerRevokeGrant } from "../hooks/useOrgManagerRevokeGrant";
import { ORG_MANAGER_LABELS } from "../labels";
import { makeDirectoryUser, makeGrant } from "./grantFixtures.testUtils";
import { RevokeGrantConfirmationDialog } from "./RevokeGrantConfirmationDialog";
import { useRevokeGrantConfirmation } from "./useRevokeGrantConfirmation";

type OrgManagerActions = ReturnType<typeof useOrgManagerActions>;
type MutationParams = Parameters<typeof useOrgManagerMutations>[0];

afterEach(() => {
  cleanup();
  mock.restore();
});

const bobGrant = makeGrant();

const editorsGrant = makeGrant({
  groupId: "group-editors",
  groupName: "Editors",
  subjectId: "group-editors",
  subjectType: "group",
  userId: null,
});

function createStateBox<T>(initial: T) {
  let value = initial;
  const set = mock((next: SetStateAction<T>) => {
    value = typeof next === "function" ? (next as (c: T) => T)(value) : next;
  });
  return {
    get value() {
      return value;
    },
    set,
  };
}

function createHarness(options: {
  active?: () => boolean;
  currentUserId?: string | null;
  groups?: ReadonlyArray<OrganizationGroupSummary>;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string>;
  revokeGrant: (grant: OrganizationContainerGrant) => Promise<unknown>;
}) {
  const capturedErrors: unknown[] = [];
  const diagnostics: AppDiagnostics = {
    addBreadcrumb: () => undefined,
    captureError: (error) => {
      capturedErrors.push(error);
    },
  };
  const errorState = createStateBox<string | null>(null);
  const mutatingState = createStateBox(false);
  const grantsState = createStateBox<OrganizationContainerGrants | null>({
    grants: [bobGrant, editorsGrant],
    organizationId: "org-1",
  });
  const groupContainersState =
    createStateBox<OrganizationGroupContainers | null>({
      containers: [editorsGrant],
      groupId: "group-editors",
      organizationId: "org-1",
    });
  const userDetailState = createStateBox<OrganizationUserDetail | null>({
    grants: { directGrants: [bobGrant], groupGrants: [editorsGrant] },
    groups: [],
    organizationId: "org-1",
    user: makeDirectoryUser(),
  });
  const Wrapper = ({ children }: PropsWithChildren) => (
    <LogProvider diagnostics={diagnostics}>{children}</LogProvider>
  );
  const hook = renderHook(
    () =>
      useOrgManagerRevokeGrant({
        currentUserId: options.currentUserId ?? "user-alice",
        directory: null,
        groups: options.groups ?? [],
        isOperationActive: options.active ?? (() => true),
        organizationId: "org-1",
        orgManagerActions: {
          revokeGrant: options.revokeGrant,
        } as unknown as OrgManagerActions,
        profileDisplayNamesByUserId:
          options.profileDisplayNamesByUserId ?? new Map([["user-bob", "Bob"]]),
        setError: errorState.set,
        setGrants: grantsState.set,
        setGroupContainers: groupContainersState.set,
        setMutating: mutatingState.set,
        setUserDetail: userDetailState.set,
      }),
    { wrapper: Wrapper },
  );

  return {
    capturedErrors,
    get error() {
      return errorState.value;
    },
    get grants() {
      return grantsState.value;
    },
    get groupContainers() {
      return groupContainersState.value;
    },
    get mutating() {
      return mutatingState.value;
    },
    get userDetail() {
      return userDetailState.value;
    },
    revokeGrant: hook.result.current,
  };
}

test("failed user grant revocation warns that the user still has access and preserves diagnostics", async () => {
  const networkFailure = new Error("Failed to fetch");
  const harness = createHarness({
    revokeGrant: async () => {
      throw networkFailure;
    },
  });

  await act(async () => {
    await harness.revokeGrant(bobGrant);
  });

  expect(harness.error).toBe("Bob still has access to this folder. Try again.");
  expect(harness.mutating).toBe(false);
  expect(harness.capturedErrors).toEqual([networkFailure]);
  expect(harness.grants?.grants).toHaveLength(2);
  expect(harness.userDetail?.grants.directGrants).toHaveLength(1);
});

test("failed user grant revocation falls back when the user name is missing or self", async () => {
  const unnamed = createHarness({
    profileDisplayNamesByUserId: new Map(),
    revokeGrant: async () => {
      throw new Error("409 conflict");
    },
  });

  await act(async () => {
    await unnamed.revokeGrant(bobGrant);
  });
  expect(unnamed.error).toBe(
    "This person still has access to this folder. Try again.",
  );

  const self = createHarness({
    currentUserId: "user-bob",
    profileDisplayNamesByUserId: new Map(),
    revokeGrant: async () => {
      throw new Error("container_descendant_rekeys_inaccessible");
    },
  });

  await act(async () => {
    await self.revokeGrant(bobGrant);
  });
  expect(self.error).toBe("You still have access to this folder. Try again.");
});

test("failed group grant revocation warns that the group still has access", async () => {
  const namedGroup = createHarness({
    revokeGrant: async () => {
      throw new Error("Container grant revocation failed");
    },
  });

  await act(async () => {
    await namedGroup.revokeGrant(editorsGrant);
  });
  expect(namedGroup.error).toBe(
    "Editors still has access to this folder. Try again.",
  );
  expect(namedGroup.groupContainers?.containers).toHaveLength(1);

  const unnamedGroup = createHarness({
    revokeGrant: async () => {
      throw new Error("Container grant revocation failed");
    },
  });

  await act(async () => {
    await unnamedGroup.revokeGrant({ ...editorsGrant, groupName: null });
  });
  expect(unnamedGroup.error).toBe(
    "This group still has access to this folder. Try again.",
  );
});

for (const journalError of [
  new PendingPrincipalMutationError(),
  new PrincipalMutationOutcomeUnknownError(),
  new UnreadablePrincipalMutationError("record-1", "format"),
]) {
  test(`group grant revocation preserves ${journalError.name} without contradicting pending policy recovery`, async () => {
    const harness = createHarness({
      revokeGrant: async () => {
        throw journalError;
      },
    });

    await act(async () => {
      await harness.revokeGrant(editorsGrant);
    });

    expect(harness.error).toBe(journalError.message);
    expect(harness.capturedErrors).toEqual([journalError]);
  });
}

test("ambiguous remote, timeout, and engine-loss errors warn that the target may still have access", async () => {
  const errors = [
    new EngineRemoteWorkflowError("HTTP 503", {
      operation: "revoke",
      serverMayHaveCommitted: true,
      status: 503,
    }),
    new WorkflowTimeoutError("revoke", 30_000),
    new EngineLostError("The engine was replaced."),
  ];
  for (const ambiguous of errors) {
    const harness = createHarness({
      revokeGrant: async () => {
        throw ambiguous;
      },
    });
    await act(async () => {
      await harness.revokeGrant(bobGrant);
    });
    expect(harness.error).toBe(
      "Bob may still have access to this folder. Refresh to check, or try again.",
    );
    expect(harness.capturedErrors).toEqual([ambiguous]);
  }
});

test("failed grant revocation ignores stale scopes and clears after a successful retry", async () => {
  let active = true;
  let shouldFail = true;
  const stale = createHarness({
    active: () => active,
    revokeGrant: async () => {
      active = false;
      throw new Error("stale failure");
    },
  });

  await act(async () => {
    await stale.revokeGrant(bobGrant);
  });
  expect(stale.error).toBeNull();
  expect(stale.capturedErrors).toEqual([]);

  const retryable = createHarness({
    revokeGrant: async () => {
      if (shouldFail) {
        throw new Error("temporary failure");
      }
      return {};
    },
  });

  await act(async () => {
    await retryable.revokeGrant(editorsGrant);
  });
  expect(retryable.error).toBe(
    "Editors still has access to this folder. Try again.",
  );
  expect(retryable.grants?.grants).toHaveLength(2);

  shouldFail = false;
  await act(async () => {
    await retryable.revokeGrant(editorsGrant);
  });
  expect(retryable.error).toBeNull();
  expect(retryable.grants?.grants).toEqual([bobGrant]);
  expect(retryable.groupContainers?.containers).toEqual([]);
  expect(retryable.userDetail?.grants.groupGrants).toEqual([]);
});

test("useOrgManagerMutations forwards profile names to revokeGrant failure copy", async () => {
  spyOn(identityLinks, "useIdentityLinks").mockReturnValue(
    {} as ReturnType<typeof identityLinks.useIdentityLinks>,
  );
  const errorState = createStateBox<string | null>(null);
  const noop = () => undefined;
  const scope = { organizationId: "org-1" };
  const view = renderHook(
    () =>
      useOrgManagerMutations({
        appData: { auth: { organizationId: "org-1", userId: "user-alice" } },
        directory: null,
        groupNameDraft: "",
        groups: [],
        keyCapabilities: { canDecrypt: true, canSign: true },
        openGroupRoute: noop,
        orgManagerActions: {
          captureOperationScope: () => scope,
          isOperationScopeActive: () => true,
          revokeGrant: async () => {
            throw new Error("network down");
          },
        },
        profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]),
        refreshDirectoryAndGroups: async () => undefined,
        sendDialogEvent: noop,
        setError: errorState.set,
        setGrants: noop,
        setGroupContainers: noop,
        setMutating: noop,
        setUserDetail: noop,
      } as unknown as MutationParams),
    { wrapper: LogProvider },
  );

  await act(async () => {
    await view.result.current.revokeGrant(bobGrant);
  });
  expect(errorState.value).toBe(
    "Bob still has access to this folder. Try again.",
  );
});

test("confirming revoke closes the dialog and surfaces the still-has-access banner on failure", async () => {
  const scope = {
    containerId: "container-1",
    domainScope: createDomainScope(),
    generation: {},
    organizationId: "org-1",
    signingFingerprint: "sig-alice",
    userId: "user-alice",
  };

  function RevokeGrantFlow() {
    const [error, setError] = useState<string | null>(null);
    const [mutating, setMutating] = useState(false);
    const [grants, setGrants] = useState<OrganizationContainerGrants | null>({
      grants: [bobGrant],
      organizationId: "org-1",
    });
    const [, setGroupContainers] = useState<OrganizationGroupContainers | null>(
      null,
    );
    const [, setUserDetail] = useState<OrganizationUserDetail | null>(null);
    const revokeGrant = useOrgManagerRevokeGrant({
      currentUserId: "user-alice",
      directory: null,
      groups: [],
      isOperationActive: () => true,
      organizationId: "org-1",
      orgManagerActions: {
        revokeGrant: async () => {
          throw new Error("Container revocation exceeded stale retry attempts");
        },
      } as unknown as OrgManagerActions,
      profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]),
      setError,
      setGrants,
      setGroupContainers,
      setMutating,
      setUserDetail,
    });
    const dialog = useRevokeGrantConfirmation({
      canRevokeGrants: true,
      captureOperationScope: () => scope,
      isOperationScopeActive: (owner) => owner === scope,
      mutating,
      organizationId: "org-1",
      revokeGrant,
    });

    return (
      <div>
        {error && (
          <MiniAppStatus className="org-manager-error" tone="error">
            {error}
          </MiniAppStatus>
        )}
        {grants?.grants.map((grant) => (
          <button
            key={grant.subjectId}
            onClick={() =>
              dialog.requestRevokeGrant({ ...grant, personName: "Bob" })
            }
            type="button"
          >
            Revoke Bob
          </button>
        ))}
        <RevokeGrantConfirmationDialog
          busy={mutating}
          grant={dialog.grantPendingRevoke}
          onCancel={dialog.closeRevokeGrantDialog}
          onConfirm={dialog.confirmRevokeGrant}
        />
      </div>
    );
  }

  const view = render(
    <LogProvider>
      <RevokeGrantFlow />
    </LogProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Revoke Bob" }));
  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.revoke }),
  );

  await waitFor(() => {
    expect(
      view.getByText("Bob still has access to this folder. Try again."),
    ).toBeTruthy();
  });
  expect(
    view.queryByRole("dialog", {
      name: ORG_MANAGER_LABELS.revokeGrantConfirmationTitle,
    }),
  ).toBeNull();
  expect(view.getByRole("button", { name: "Revoke Bob" })).toBeTruthy();
});
