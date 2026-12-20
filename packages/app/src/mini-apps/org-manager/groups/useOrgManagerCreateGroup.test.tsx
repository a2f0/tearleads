import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as identityLinks from "../../../providers/identity-links/useIdentityLinks";
import { LogProvider } from "../../../providers/logging/LogProvider";
import { useOrgManagerMutations } from "../hooks/useOrgManagerMutations";
import { useOrgManagerDialogs } from "../model/useOrgManagerDialogs";

type Params = Parameters<typeof useOrgManagerMutations>[0];

afterEach(() => {
  cleanup();
  mock.restore();
});

function renderCreateGroup(createGroup: (name: string) => Promise<unknown>) {
  spyOn(identityLinks, "useIdentityLinks").mockReturnValue({
    createLink: async () => "unused",
    createLinkFor: async () => null,
    linkFromToken: (token) => token,
    resolveVerified: async () => null,
    verifyLink: async () => {
      throw new Error("unused");
    },
  });
  const setError = mock((_error: unknown) => undefined);
  const scope = { organizationId: "org-a" };
  const orgManagerActions = {
    captureOperationScope: () => scope,
    createGroup,
    isOperationScopeActive: () => true,
  };
  const noop = () => undefined;
  const view = renderHook(
    () => {
      const dialogs = useOrgManagerDialogs({
        canCreateGroup: true,
        canImportRosterUser: true,
        mutating: false,
        selectGroup: noop,
        setError,
        setOrgManagerView: noop,
        setView: noop,
      });
      const mutations = useOrgManagerMutations({
        appData: { auth: { organizationId: "org-a", userId: "alice" } },
        directory: null,
        groupNameDraft: dialogs.groupNameDraft,
        groups: [],
        keyCapabilities: { canDecrypt: true, canSign: true },
        openGroupRoute: noop,
        orgManagerActions,
        refreshDirectoryAndGroups: async () => undefined,
        sendDialogEvent: dialogs.sendDialogEvent,
        setError,
        setMutating: noop,
      } as unknown as Params);
      return { dialogs, mutations };
    },
    { wrapper: LogProvider },
  );
  return { setError, view };
}

test("a group that could not be created keeps the name that was typed", async () => {
  let refusal: Error | null = new Error("the state held for it is stale");
  const { setError, view } = renderCreateGroup(async () => {
    if (refusal) throw refusal;
    return { groupId: "family" };
  });
  act(() => view.result.current.dialogs.openCreateGroupDialog());
  act(() => view.result.current.dialogs.setGroupNameDraft("Family Care"));

  await act(() => view.result.current.mutations.createGroup());
  expect(setError).toHaveBeenLastCalledWith(refusal.message);
  expect(view.result.current.dialogs.isCreateGroupDialogOpen).toBe(true);
  expect(view.result.current.dialogs.groupNameDraft).toBe("Family Care");

  refusal = null;
  await act(() => view.result.current.mutations.createGroup());
  expect(view.result.current.dialogs.isCreateGroupDialogOpen).toBe(false);
});
