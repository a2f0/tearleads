import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import {
  type ContainerInfo,
  type ContainerShareAccessLevel,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { EngineRemoteWorkflowError } from "@tearleads/client-sdk/engine-workflows";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  waitFor,
  within,
} from "@testing-library/react";
import { createMockEngineClient } from "../../../../../test/helpers/engine/mockEngineClient";
import {
  containerInfo,
  grant,
  openMenuOptions,
  openUserShare,
  panelElement,
  pass,
  picked,
  pickOption,
  READ_MODEL,
  READ_MODEL_WITH_GROUPS,
  rows,
  type ShareWithUser,
  shareIsOff,
} from "../../../../../test/helpers/explorer/containerInfoPanelKit";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import * as IdentityEngineClient from "../../../../providers/engine/useIdentityEngineClient";
import {
  CONTAINER_INFO_COLLECT_MS,
  CONTAINER_INFO_REST_MS,
} from "../../../../stores/explorer/containerInfoRefreshMachine";
import { EXPLORER_LABELS } from "../../labels";
import { useExplorerContainerInfoUserShare } from "../sharing/containerInfoShareActions";
import type { ExplorerContainerInfoGrant } from "../sharing/containerInfoShareTargets";

afterEach(() => cleanup());

function renderPanel(shareWithUser: ShareWithUser) {
  return renderInfoPage(panelElement(shareWithUser));
}

test.each(["read", "write", "admin"] as const)(
  "a roster share delegates %s admission to the SDK",
  async (accessLevel) => {
    const shareCalls: Array<[string, string, ContainerShareAccessLevel]> = [];
    const view = renderPanel(async (containerId, userId, accessLevel) => {
      shareCalls.push([containerId, userId, accessLevel]);
      return true;
    });
    await openUserShare(view);

    const userOptions = openMenuOptions(view, "User");
    expect(
      userOptions.map(
        (option) =>
          option.querySelector(".mini-app-select-menu-label")?.textContent,
      ),
    ).toEqual(["Bob", "Carol", "Erin"]);
    // No user is preselected: Share waits for an explicit pick.
    expect(
      view.getByRole("button", { name: "Share" }).hasAttribute("disabled"),
    ).toBe(true);
    const carol = userOptions[1];
    if (!carol) {
      throw new Error("Expected the Carol option.");
    }
    fireEvent.click(carol);
    pickOption(view, "Permission", accessLevel);
    fireEvent.click(view.getByRole("button", { name: "Share" }));

    await waitFor(() => {
      expect(shareCalls).toEqual([["container-1", "user-carol", accessLevel]]);
    });
    const grants = view
      .getByRole("heading", { name: "Principal Grants" })
      .closest("section");
    if (!(grants instanceof HTMLElement)) {
      throw new Error("Expected the grants section.");
    }
    await waitFor(() => {
      expect(within(grants).getByText("Carol")).toBeTruthy();
    });
    expect(within(grants).getByText("Erin")).toBeTruthy();
  },
);

const NEEDS_LINK: ShareWithUser = async (_containerId, userId) => {
  throw new UnverifiedUserIdentityError(userId);
};
const ASKS_FOR_LINK =
  "This device could not authenticate the recipient. Verify their identity link and try sharing again.";

// A directory choice never proves identity. All permissions pass through SDK
// admission; refusal must not promise that lowering access bypasses it. The store
// answers false for each refusal that the app has no words for, such as that of an
// engine whose live sync has not started.
test.each([
  ["read share without an identity link", "read", NEEDS_LINK, ASKS_FOR_LINK],
  ["write share without an identity link", "write", NEEDS_LINK, ASKS_FOR_LINK],
  ["admin share without an identity link", "admin", NEEDS_LINK, ASKS_FOR_LINK],
  [
    "share without a new folder key",
    "write",
    async () => {
      throw new EngineRemoteWorkflowError("HTTP 503", {
        errorCode: "folder_key_not_renewed",
        operation: "share",
      });
    },
    EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey,
  ],
  [
    "share that failed otherwise",
    "write",
    async () => false,
    "Failed to share container with user.",
  ],
] as const)(
  "a refused %s says so and grants nothing",
  async (_name, accessLevel, share, says) => {
    const view = renderPanel(share);
    await openUserShare(view);
    pickOption(view, "User", "Bob");
    pickOption(view, "Permission", accessLevel);
    fireEvent.click(view.getByRole("button", { name: "Share" }));

    await waitFor(() => {
      expect(view.getByText(says)).toBeTruthy();
    });

    const grants = view
      .getByRole("heading", { name: "Principal Grants" })
      .closest("section");
    if (!(grants instanceof HTMLElement))
      throw new Error("Expected grants section");
    expect(within(grants).queryByText("Bob")).toBeNull();
  },
);

// A roster refresh can drop the chosen person (disabled here). The pick must
// clear rather than move to another member, so Share cannot reach the wrong
// person.
test("a chosen user who leaves the roster clears the pick", async () => {
  const shareCalls: string[] = [];
  const shareWithUser: ShareWithUser = async (_containerId, userId) => {
    shareCalls.push(userId);
    return true;
  };
  const view = renderPanel(shareWithUser);
  await openUserShare(view);
  pickOption(view, "User", "Bob");

  view.rerender(
    panelElement(shareWithUser, {
      ...READ_MODEL,
      directory: {
        ...READ_MODEL.directory,
        users: READ_MODEL.directory.users.map((user) =>
          user.userId === "user-bob"
            ? {
                ...user,
                disabledAt: "2026-05-25T12:00:00.000Z",
                status: "disabled",
              }
            : user,
        ),
      },
    }),
  );

  await waitFor(() => {
    expect(view.getByRole("combobox", { name: "User" }).textContent).toBe(
      "Choose a user",
    );
  });
  const share = view.getByRole("button", { name: "Share" });
  expect(share.hasAttribute("disabled")).toBe(true);
  fireEvent.click(share);
  expect(shareCalls).toEqual([]);
});

// A share outlives a switch to another folder. Its reload and its failure
// belong to the folder it started in, so neither may land on the one shown.
test("a share settling after a folder switch leaves the new folder alone", async () => {
  const outcomes = [
    (pending: PromiseWithResolvers<boolean>) => pending.resolve(true),
    (pending: PromiseWithResolvers<boolean>) => pending.resolve(false),
    (pending: PromiseWithResolvers<boolean>) =>
      pending.reject(new Error("share failed")),
  ];
  for (const settle of outcomes) {
    const pending = Promise.withResolvers<boolean>();
    let shareStarted = false;
    const reloads: unknown[] = [];
    const panelErrors: Array<string | null> = [];
    const view = renderHook(
      (props: { containerId: string }) =>
        useExplorerContainerInfoUserShare({
          canShareContainer: true,
          containerId: props.containerId,
          isSubmitting: false,
          logError: () => undefined,
          reloadContainerInfo: async (options) => {
            reloads.push(options);
          },
          setSubmitState: () => undefined,
          setPanelError: (error) => {
            panelErrors.push(error);
          },
          shareScope: {
            domainScope: {},
            organizationId: "org-1",
            signingFingerprint: "fingerprint-1",
            userId: "user-self",
          },
          shareWithUser: () => {
            shareStarted = true;
            return pending.promise;
          },
        }),
      { initialProps: { containerId: "container-1" } },
    );

    let submitted: Promise<void> | undefined;
    act(() => {
      submitted = view.result.current({
        accessLevel: "write",
        failureLabel: "Failed to share container with user.",
        userId: "user-bob",
      });
    });
    await waitFor(() => {
      expect(shareStarted).toBe(true);
    });
    view.rerender({ containerId: "container-2" });
    await act(async () => {
      settle(pending);
      await submitted;
    });

    expect(reloads).toEqual([]);
    // Only the clear from the share's own start.
    expect(panelErrors).toEqual([null]);
    view.unmount();
  }
});

describe("the Sharing tab, while it stays open", () => {
  let engine: ReturnType<typeof createMockEngineClient>;
  let engineSpy: ReturnType<typeof spyOn>;
  /** Who has access, as the server has it. */
  let answer: () => Promise<ContainerInfo>;
  let loads: number;

  beforeEach(() => {
    jest.useFakeTimers();
    engine = createMockEngineClient();
    engineSpy = spyOn(
      IdentityEngineClient,
      "useIdentityEngineClient",
    ).mockReturnValue(engine.client);
    loads = 0;
  });

  afterEach(() => {
    engineSpy.mockRestore();
    jest.useRealTimers();
  });

  function serverHas(...grants: ExplorerContainerInfoGrant[]) {
    answer = async () => containerInfo(grants);
  }

  const failure = "Info could not be loaded.";
  function serverFails() {
    answer = () => Promise.reject(new Error(failure));
  }

  /** The panel, which has the group names already, as its revision says. */
  const element = panelElement(
    async () => true,
    READ_MODEL_WITH_GROUPS,
    async () => {
      loads += 1;
      return answer();
    },
  );
  const panel = (change: { containerId?: string; online?: boolean } = {}) => ({
    ...element,
    props: { ...element.props, readModelRevision: 1, ...change },
  });
  const show = async (
    view: ReturnType<typeof renderInfoPage>,
    change: Parameters<typeof panel>[0],
  ) => {
    view.rerender(panel(change));
    await pass(0);
  };

  /** The panel's Sharing tab, open for so long that a change is loaded soon. */
  async function openSharing() {
    const view = renderInfoPage(panel());
    await pass(0);
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
    await pass(CONTAINER_INFO_REST_MS);
    expect(loads).toBe(1);
    return view;
  }

  /** The engine reports that the access to a folder may have changed. */
  async function reportChange() {
    act(() => engine.emitSlice("org-manager"));
    await pass(CONTAINER_INFO_COLLECT_MS);
  }

  test("a removal and a new level from another device show in the open panel", async () => {
    serverHas(grant("user-carol"), grant("user-erin", "read"));
    const view = await openSharing();
    expect(rows(view)).toEqual(["Carol user write", "Erin user read"]);

    serverHas(grant("user-carol", "read"), grant("user-erin", "read"));
    await reportChange();
    expect(rows(view)).toEqual(["Carol user read", "Erin user read"]);

    await pass(CONTAINER_INFO_REST_MS);
    serverHas(grant("user-erin", "read"));
    await reportChange();
    expect(rows(view)).toEqual(["Erin user read"]);
    expect(loads).toBe(3);
  });

  test("several changes in a row cause one load", async () => {
    serverHas(grant("user-carol"));
    const view = await openSharing();
    serverHas();
    act(() => {
      for (let change = 0; change < 8; change += 1) {
        engine.emitSlice("org-manager");
      }
    });
    await pass(CONTAINER_INFO_COLLECT_MS);
    expect(rows(view)).toEqual([]);
    await pass(CONTAINER_INFO_REST_MS * 10);
    expect(loads).toBe(2);
  });

  test("the panel shows the old rows, and no loading, until the new ones are there", async () => {
    serverHas(grant("user-carol"));
    const view = await openSharing();
    const later = Promise.withResolvers<ContainerInfo>();
    answer = () => later.promise;
    await reportChange();
    expect(loads).toBe(2);
    expect(rows(view)).toEqual(["Carol user write"]);
    expect(view.container.textContent).not.toContain("Loading");
    await act(async () => later.resolve(containerInfo([])));
    expect(rows(view)).toEqual([]);
  });

  test("a chosen user and permission stay, until that user has access", async () => {
    serverHas(grant("user-erin", "read"));
    const view = await openSharing();
    pickOption(view, "Share with", "User");
    pickOption(view, "User", "Bob");
    pickOption(view, "Permission", "admin");

    serverHas(grant("user-carol"), grant("user-erin", "read"));
    await reportChange();
    expect(picked(view, "User")).toContain("Bob");
    expect(picked(view, "Permission")).toBe("admin");

    await pass(CONTAINER_INFO_REST_MS);
    serverHas(grant("user-bob"), grant("user-carol"));
    await reportChange();
    expect(picked(view, "User")).toBe("Choose a user");
    expect(picked(view, "Permission")).toBe("admin");
  });

  test("no group is the target before anyone chose it", async () => {
    serverHas();
    const view = await openSharing();
    serverHas(grant("group-Admins"));
    await reportChange();
    expect(picked(view, "Group")).toBe("Choose a group");
    expect(shareIsOff(view)).toBe(true);
    pickOption(view, "Group", "Editors");
    expect(shareIsOff(view)).toBe(false);
  });

  test("a chosen group never turns into another one", async () => {
    serverHas();
    const view = await openSharing();
    pickOption(view, "Group", "Editors");

    serverHas(grant("group-Admins"));
    await reportChange();
    expect(picked(view, "Group")).toBe("Editors");

    await pass(CONTAINER_INFO_REST_MS);
    serverHas(grant("group-Admins"), grant("group-Editors"));
    await reportChange();
    expect(picked(view, "Group")).toBe("Choose a group");
    expect(openMenuOptions(view, "Group")).toHaveLength(3);
    expect(shareIsOff(view)).toBe(true);
  });

  for (const [field, label, granted] of [
    ["Group", "Editors", grant("group-Editors")],
    ["User", "Bob", grant("user-bob")],
  ] as const) {
    test(`a chosen ${field.toLowerCase()} that got access and lost it is not chosen again`, async () => {
      serverHas();
      const view = await openSharing();
      pickOption(view, "Share with", field);
      pickOption(view, field, label);
      serverHas(granted);
      await reportChange();
      expect(rows(view)).toHaveLength(1);
      await pass(CONTAINER_INFO_REST_MS);
      serverHas();
      await reportChange();
      expect(rows(view)).toEqual([]);
      expect(picked(view, field)).toBe(`Choose a ${field.toLowerCase()}`);
      expect(shareIsOff(view)).toBe(true);
    });
  }

  test("a reload that fails keeps the rows, and is tried again", async () => {
    serverHas(grant("user-carol"));
    const view = await openSharing();
    serverFails();
    await reportChange();
    expect(rows(view)).toEqual(["Carol user write"]);
    expect(view.queryByText(failure)).not.toBeNull();
    serverHas();
    await pass(CONTAINER_INFO_REST_MS);
    expect(rows(view)).toEqual([]);
    expect(view.queryByText(failure)).toBeNull();
    await pass(CONTAINER_INFO_REST_MS * 10);
    expect(loads).toBe(3);
  });

  test("the error stays during a retry, and another folder starts anew", async () => {
    serverFails();
    const view = renderInfoPage(panel());
    for (const seconds of [0, 5, 10]) await pass(seconds * 1_000);
    answer = () => Promise.withResolvers<ContainerInfo>().promise;
    await pass(20_000);
    expect(loads).toBe(4);
    expect(view.queryByText(failure)).not.toBeNull();

    serverFails();
    await show(view, { containerId: "container-2" });
    serverHas();
    await pass(CONTAINER_INFO_REST_MS);
    expect(loads).toBe(6);
    expect(view.queryByText(failure)).toBeNull();
  });

  test("offline the panel keeps the rows and says so, until it is back", async () => {
    serverHas(grant("user-carol"));
    const view = await openSharing();
    serverFails();
    await reportChange();
    const note = EXPLORER_LABELS.containerInfoOffline;
    expect(view.queryByText(note)).toBeNull();
    answer = async () => ({ ...containerInfo(), remoteInfo: null });
    await show(view, { online: false });
    expect(rows(view)).toEqual(["Carol user write"]);
    expect(view.queryByText(note)).not.toBeNull();
    // The rows are no newer for a load without access data.
    expect(view.queryByText(failure)).not.toBeNull();
    fireEvent.click(view.getByRole("tab", { name: "General" }));
    expect(view.queryByText(note)).toBeNull();
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
    await pass(CONTAINER_INFO_REST_MS * 10);
    expect(loads).toBe(3);
    serverHas();
    await show(view, { online: true });
    expect(rows(view)).toEqual([]);
    expect(view.queryByText(note)).toBeNull();
    expect(view.queryByText(failure)).toBeNull();
    expect(loads).toBe(4);
  });
});
