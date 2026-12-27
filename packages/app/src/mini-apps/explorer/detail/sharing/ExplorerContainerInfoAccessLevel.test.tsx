import { afterEach, describe, expect, test } from "bun:test";
import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { EngineRemoteWorkflowError } from "@tearleads/client-sdk/engine-workflows";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { cloneElement } from "react";
import {
  containerInfo,
  grant,
  openMenuOptions,
  openUserShare,
  panelElement,
  picked,
  pickOption,
  READ_MODEL,
  READ_MODEL_WITH_GROUPS,
  rows,
  type ShareWithUser,
} from "../../../../../test/helpers/containerInfoPanelKit";
import {
  createTestContainerGroup,
  createTestContainerSecurity,
} from "../../../../../test/helpers/explorer/containerInfoFixtures";
import { EXPLORER_LABELS } from "../../labels";
import {
  getContainerInfoShareableGroups,
  getShareableUserOptions,
} from "./containerInfoShareTargets";

afterEach(() => cleanup());

function withGroups(
  grants: Parameters<typeof containerInfo>[0],
  groups = READ_MODEL_WITH_GROUPS.groups,
  options?: {
    inherited?: boolean;
    parentContainerId?: string | null;
  },
): ContainerInfo {
  const base = containerInfo(grants);
  const security = createTestContainerSecurity(1);
  const leaf = security.path[0];
  if (!base.remoteInfo || !leaf) {
    throw new Error("Expected remote info and security leaf.");
  }
  const parentContainerId =
    options?.parentContainerId === undefined
      ? "root-container"
      : options.parentContainerId;
  return {
    ...base,
    remoteInfo: {
      ...base.remoteInfo,
      grantRows: base.remoteInfo.grantRows.map((row) =>
        options?.inherited
          ? { ...row, inherited: true, sourceContainerId: "parent-1" }
          : row,
      ),
      grants: options?.inherited ? [] : base.remoteInfo.grants,
      groups: [...groups],
      security: {
        ...security,
        path: [{ ...leaf, parentContainerId }],
      },
    },
  };
}

describe("changing direct access levels in the Sharing panel", () => {
  test("a directly granted user can be upgraded and downgraded from the User picker", async () => {
    const shareCalls: Array<[string, string, ContainerShareAccessLevel]> = [];
    let currentLevel: ContainerShareAccessLevel = "read";
    const shareWithUser: ShareWithUser = async (
      containerId,
      userId,
      accessLevel,
    ) => {
      shareCalls.push([containerId, userId, accessLevel]);
      currentLevel = accessLevel;
      return true;
    };
    const view = render(
      panelElement(shareWithUser, READ_MODEL, async () =>
        containerInfo([grant("user-erin", currentLevel)]),
      ),
    );
    await openUserShare(view);

    const options = openMenuOptions(view, "User");
    const erinOption = options.find(
      (option) =>
        option.querySelector(".mini-app-select-menu-label")?.textContent ===
        "Erin",
    );
    expect(
      erinOption?.querySelector(".mini-app-select-menu-option-secondary")
        ?.textContent,
    ).toBe("user-erin · read");
    if (!erinOption) throw new Error("Expected Erin option.");
    fireEvent.click(erinOption);

    // Selecting Erin loads her current direct level and keeps submit disabled
    // until a different permission is chosen.
    expect(
      view.getByRole("heading", { name: "Change Permission" }),
    ).toBeTruthy();
    expect(picked(view, "Permission")).toBe("read");
    const updateButton = view.getByRole("button", {
      name: "Update Permission",
    });
    expect(updateButton.hasAttribute("disabled")).toBe(true);

    // Submitting with no change (e.g. Enter) sends nothing.
    const form = updateButton.closest("form");
    if (!form) throw new Error("Expected form.");
    fireEvent.submit(form);
    expect(shareCalls).toEqual([]);

    // Upgrade Erin from read -> admin.
    pickOption(view, "Permission", "admin");
    expect(updateButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(updateButton);

    await waitFor(() => {
      expect(shareCalls).toEqual([["container-1", "user-erin", "admin"]]);
    });
    await waitFor(() => {
      expect(rows(view)).toEqual(["Erin user admin"]);
      expect(picked(view, "User")).toBe("Choose a user");
      expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
    });

    // Downgrade Erin from admin -> write.
    pickOption(view, "User", "Erin");
    expect(picked(view, "Permission")).toBe("admin");
    pickOption(view, "Permission", "write");
    fireEvent.click(view.getByRole("button", { name: "Update Permission" }));

    await waitFor(() => {
      expect(shareCalls).toEqual([
        ["container-1", "user-erin", "admin"],
        ["container-1", "user-erin", "write"],
      ]);
      expect(rows(view)).toEqual(["Erin user write"]);
    });
  });

  test("the Principal Grants row menu Change Permission preselects a direct user and focuses Permission", async () => {
    const shareCalls: Array<[string, string, ContainerShareAccessLevel]> = [];
    const pending = Promise.withResolvers<boolean>();
    const view = render(
      panelElement(
        async (containerId, userId, accessLevel) => {
          shareCalls.push([containerId, userId, accessLevel]);
          return pending.promise;
        },
        READ_MODEL_WITH_GROUPS,
        async () => withGroups([grant("user-erin", "read")]),
      ),
    );
    await waitFor(() => {
      expect(view.getByText("Local Details")).toBeTruthy();
    });
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
    // Starts on Group; choosing Change Permission on Erin's row switches to User.
    expect(picked(view, "Share with")).toBe("Group");

    fireEvent.click(view.getByRole("button", { name: "Actions for Erin" }));
    fireEvent.click(view.getByRole("button", { name: "Change Permission" }));

    expect(picked(view, "Share with")).toBe("User");
    expect(picked(view, "User")).toBe("Erin");
    expect(picked(view, "Permission")).toBe("read");
    await waitFor(() => {
      expect(document.activeElement).toBe(
        view.getByRole("combobox", { name: "Permission" }),
      );
    });

    pickOption(view, "Permission", "write");
    fireEvent.click(view.getByRole("button", { name: "Update Permission" }));

    await waitFor(() => {
      expect(view.getByText("Updating permission...")).toBeTruthy();
      expect(shareCalls).toEqual([["container-1", "user-erin", "write"]]);
    });
    pending.resolve(true);
    await waitFor(() => {
      expect(rows(view)).toEqual(["Erin user write"]);
    });
  });

  test("a directly granted group can change permission via the row menu and binds its displayed name", async () => {
    const groupCalls: Array<{
      accessLevel: ContainerShareAccessLevel;
      containerId: string;
      expectedGroupName: string;
      groupId: string;
    }> = [];
    let currentLevel: ContainerShareAccessLevel = "write";
    const element = cloneElement(
      panelElement(
        async () => true,
        READ_MODEL_WITH_GROUPS,
        async () => withGroups([grant("group-Editors", currentLevel)]),
      ),
      {
        shareWithGroup: async (
          containerId: string,
          groupId: string,
          accessLevel: ContainerShareAccessLevel,
          options: { expectedGroupName: string },
        ) => {
          groupCalls.push({
            accessLevel,
            containerId,
            expectedGroupName: options.expectedGroupName,
            groupId,
          });
          currentLevel = accessLevel;
          return true;
        },
      },
    );
    const view = render(element);
    await waitFor(() => {
      expect(view.getByText("Local Details")).toBeTruthy();
    });
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));

    fireEvent.click(view.getByRole("button", { name: "Actions for Editors" }));
    fireEvent.click(view.getByRole("button", { name: "Change Permission" }));

    expect(picked(view, "Group")).toBe("Editors");
    expect(picked(view, "Permission")).toBe("write");
    pickOption(view, "Permission", "read");
    fireEvent.click(view.getByRole("button", { name: "Update Permission" }));

    await waitFor(() => {
      expect(groupCalls).toEqual([
        {
          accessLevel: "read",
          containerId: "container-1",
          expectedGroupName: "Editors",
          groupId: "group-Editors",
        },
      ]);
      expect(rows(view)).toEqual(["Editors group read"]);
    });
  });

  test("built-in root Admins grant is excluded while Members on root and Admins on child folders stay editable", async () => {
    const groups = [
      createTestContainerGroup({ groupId: "group-admins", name: "Admins" }),
      {
        ...createTestContainerGroup({
          groupId: "group-members",
          name: "Members",
        }),
        isBuiltin: true,
      },
      createTestContainerGroup({ groupId: "group-editors", name: "Editors" }),
    ];
    const readModel: OrganizationDirectoryAndGroups = {
      ...READ_MODEL,
      groups,
      memberGroupId: "group-members",
    };

    const rootInfo = withGroups(
      [
        grant("group-admins", "admin"),
        grant("group-members", "read"),
        grant("group-editors", "write"),
      ],
      groups,
      { parentContainerId: null },
    );
    if (!rootInfo.remoteInfo) throw new Error("Expected root remoteInfo.");
    expect(
      getContainerInfoShareableGroups(rootInfo.remoteInfo, "group-members").map(
        (group) => group.groupId,
      ),
    ).toEqual(["group-members", "group-editors"]);

    const childInfo = withGroups([grant("group-admins", "admin")], groups, {
      parentContainerId: "root-1",
    });
    if (!childInfo.remoteInfo) throw new Error("Expected child remoteInfo.");
    expect(
      getContainerInfoShareableGroups(
        childInfo.remoteInfo,
        "group-members",
      ).map((group) => group.groupId),
    ).toEqual(["group-admins", "group-members", "group-editors"]);

    const view = render(
      panelElement(
        async () => true,
        readModel,
        async () => rootInfo,
      ),
    );
    await waitFor(() => {
      expect(view.getByText("Local Details")).toBeTruthy();
    });
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));

    // Admins on root has Open only, no Change Permission.
    fireEvent.click(view.getByRole("button", { name: "Actions for Admins" }));
    expect(view.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(
      view.queryByRole("button", { name: "Change Permission" }),
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Open" }));

    // Members on root is editable.
    fireEvent.click(view.getByRole("button", { name: "Actions for Members" }));
    expect(
      view.getByRole("button", { name: "Change Permission" }),
    ).toBeTruthy();
  });

  test("inherited grants and read-only viewers do not offer Change Permission", async () => {
    const inheritedView = render(
      panelElement(
        async () => true,
        READ_MODEL_WITH_GROUPS,
        async () =>
          withGroups([grant("user-erin", "read")], undefined, {
            inherited: true,
          }),
      ),
    );
    await waitFor(() => {
      expect(inheritedView.getByText("Local Details")).toBeTruthy();
    });
    fireEvent.click(inheritedView.getByRole("tab", { name: "Sharing" }));
    fireEvent.click(
      inheritedView.getByRole("button", { name: "Actions for Erin" }),
    );
    expect(
      inheritedView.queryByRole("button", { name: "Change Permission" }),
    ).toBeNull();
    inheritedView.unmount();

    const readOnlyView = render(
      cloneElement(
        panelElement(
          async () => true,
          READ_MODEL_WITH_GROUPS,
          async () => withGroups([grant("user-erin", "read")]),
        ),
        { canShareContainer: false },
      ),
    );
    await waitFor(() => {
      expect(readOnlyView.getByText("Local Details")).toBeTruthy();
    });
    fireEvent.click(readOnlyView.getByRole("tab", { name: "Sharing" }));
    fireEvent.click(
      readOnlyView.getByRole("button", { name: "Actions for Erin" }),
    );
    expect(
      readOnlyView.queryByRole("button", { name: "Change Permission" }),
    ).toBeNull();
  });

  test("failed permission updates surface update error copy and keep the grant unchanged", async () => {
    for (const [share, expectedError] of [
      [
        async () => false,
        EXPLORER_LABELS.containerInfoUpdateUserPermissionFailure,
      ],
      [
        async () => {
          throw new EngineRemoteWorkflowError("HTTP 503", {
            errorCode: "folder_key_not_renewed",
            operation: "share",
          });
        },
        EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey,
      ],
    ] as const) {
      const view = render(
        panelElement(share, READ_MODEL, async () =>
          containerInfo([grant("user-erin", "read")]),
        ),
      );
      await openUserShare(view);
      pickOption(view, "User", "Erin");
      pickOption(view, "Permission", "write");
      fireEvent.click(view.getByRole("button", { name: "Update Permission" }));

      await waitFor(() => {
        expect(view.getByText(expectedError)).toBeTruthy();
      });
      expect(rows(view)).toEqual(["Erin user read"]);
      expect(picked(view, "User")).toBe("Erin");
      expect(picked(view, "Permission")).toBe("write");
      view.unmount();
    }
  });

  test("unnamed directly granted users show their current permission as secondary label", () => {
    const info = containerInfo([grant("user-erin", "admin")]);
    if (!info.remoteInfo) throw new Error("Expected remoteInfo.");
    const options = getShareableUserOptions(
      info.remoteInfo,
      READ_MODEL,
      undefined,
    );
    expect(options.find((option) => option.id === "user-erin")).toEqual({
      id: "user-erin",
      label: "user-erin",
      secondaryLabel: "admin",
    });
  });
});
