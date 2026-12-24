import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import * as identityLinks from "../../../providers/identity-links/useIdentityLinks";
import { useImportRosterIdentityLink } from "./useImportRosterIdentityLink";

type Params = Parameters<typeof useImportRosterIdentityLink>[0];

afterEach(() => {
  cleanup();
  mock.restore();
});

/** What the engine hands back after Bob joined. */
const JOINED = { directoryAndGroups: null, receipt: null };

/** Alice adds Bob by his identity link. Returns what happened. */
async function importBob(linkIsGenuine: boolean) {
  const steps: unknown[] = [];
  const note =
    (step: string) =>
    async (...details: unknown[]) => {
      steps.push([step, ...details]);
    };
  spyOn(identityLinks, "useIdentityLinks").mockReturnValue({
    verifyLink: async () => {
      if (!linkIsGenuine) throw new Error("not signed by Bob");
      return { userId: "bob" };
    },
  } as unknown as ReturnType<typeof identityLinks.useIdentityLinks>);
  const view = renderHook(() =>
    useImportRosterIdentityLink({
      appData: { auth: { organizationId: "org-a", userId: "alice" } },
      canImportRosterUser: true,
      directory: { organizationId: "org-a", users: [] },
      importUserIdDraft: "link-of-bob",
      isOperationActive: () => true,
      keyCapabilities: { canDecrypt: true, canSign: true },
      logError: () => {},
      memberGroupId: "members",
      orgManagerActions: {
        addUserToGroup: async (...details: unknown[]) => {
          steps.push(["added", ...details]);
          return JOINED;
        },
        loadGroupMembers: async () => ({ groupId: "members", members: [] }),
        loadUserDetail: async () => ({
          user: { profileDocumentId: "profile-of-bob", userId: "bob" },
        }),
      },
      refreshDirectoryAndGroups: note("lists"),
      refreshSelectedUserDetail: note("details"),
      selectUser: () => {},
      sendDialogEvent: note("dialog"),
      setError: note("error"),
      setMutating: () => {},
      setOrgManagerView: () => {},
    } as unknown as Params),
  );
  await act(() => view.result.current({ firstName: "Bob", lastName: "" }));
  return steps;
}

test("the lists show what the engine hands back after somebody was added", async () => {
  expect(await importBob(true)).toEqual([
    ["error", null],
    ["added", "members", "bob", "Members"],
    [
      "lists",
      {
        afterMutation: true,
        mutationResult: JOINED,
        skipNextGroupDetailsEffect: true,
      },
    ],
    ["dialog", { dialog: "importUser", type: "close" }],
    ["details", "bob"],
  ]);
});

test("nobody is added by a link that is not genuine", async () => {
  expect(await importBob(false)).toEqual([
    ["error", null],
    ["error", "not signed by Bob"],
  ]);
});
