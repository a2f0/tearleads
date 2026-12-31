import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";
import type { ContainerInfo } from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../../../test/helpers/engine/mockEngineClient";
import {
  containerInfo,
  grant,
  panelElement,
  pass,
  picked,
  pickOption,
  READ_MODEL_WITH_GROUPS,
  rows,
  shareIsOff,
} from "../../../../../test/helpers/explorer/containerInfoPanelKit";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import * as IdentityEngineClient from "../../../../providers/engine/useIdentityEngineClient";
import {
  CONTAINER_INFO_COLLECT_MS,
  CONTAINER_INFO_REST_MS,
} from "../../../../stores/explorer/containerInfoRefreshMachine";
import type { ExplorerContainerInfoGrant } from "./containerInfoShareTargets";
import {
  INITIAL_SHARE_DRAFT_STATE,
  resolveShareDraftView,
  transitionShareDraft,
} from "./shareDraftMachine";

afterEach(() => cleanup());

describe("shareDraftMachine transitions", () => {
  test("editing an existing grant keeps newAccessLevel isolated from granted levels and edits", () => {
    // Pick Erin (admin) -> displayed admin, unchanged.
    const editingErin = transitionShareDraft(INITIAL_SHARE_DRAFT_STATE, {
      hasDirectGrant: true,
      recipientId: "user-erin",
      subjectType: "user",
      type: "pickRecipient",
    });
    expect(resolveShareDraftView(editingErin, "admin")).toMatchObject({
      accessLevel: "admin",
      isUnchangedGrant: true,
      isUpdatingGrant: true,
      userId: "user-erin",
    });

    // Untouched editing follows a live remote level change without enabling update.
    expect(resolveShareDraftView(editingErin, "read")).toMatchObject({
      accessLevel: "read",
      isUnchangedGrant: true,
      isUpdatingGrant: true,
    });

    // Edit Erin to write, then switch to ungranted Bob: Bob gets default write,
    // never Erin's admin or edited level.
    const editedErin = transitionShareDraft(editingErin, {
      accessLevel: "read",
      type: "setAccessLevel",
    });
    const pickedBob = transitionShareDraft(editedErin, {
      hasDirectGrant: false,
      recipientId: "user-bob",
      subjectType: "user",
      type: "pickRecipient",
    });
    expect(resolveShareDraftView(pickedBob, undefined)).toMatchObject({
      accessLevel: "write",
      isUnchangedGrant: false,
      isUpdatingGrant: false,
      userId: "user-bob",
    });

    // Switching subjectType while editing Erin (admin) clears to Group default write.
    const switchedToGroup = transitionShareDraft(editingErin, {
      subjectType: "group",
      type: "setSubjectType",
    });
    expect(resolveShareDraftView(switchedToGroup, undefined)).toMatchObject({
      accessLevel: "write",
      groupId: "",
      isUpdatingGrant: false,
      subjectType: "group",
    });
  });

  test("reconcile clears an edit when the grant is revoked remotely", () => {
    const editing = transitionShareDraft(INITIAL_SHARE_DRAFT_STATE, {
      recipientId: "user-erin",
      subjectType: "user",
      type: "startEditGrant",
    });
    const revoked = transitionShareDraft(editing, {
      directGrantLevel: undefined,
      isRecipientShareable: true,
      type: "reconcile",
    });
    expect(revoked).toEqual({
      newAccessLevel: "write",
      status: "empty",
      subjectType: "user",
    });
  });
});

describe("Sharing panel draft isolation and remote grant updates", () => {
  let engine: ReturnType<typeof createMockEngineClient>;
  let engineSpy: ReturnType<typeof spyOn>;
  let answer: () => Promise<ContainerInfo>;

  beforeEach(() => {
    jest.useFakeTimers();
    engine = createMockEngineClient();
    engineSpy = spyOn(
      IdentityEngineClient,
      "useIdentityEngineClient",
    ).mockReturnValue(engine.client);
  });

  afterEach(() => {
    engineSpy.mockRestore();
    jest.useRealTimers();
  });

  function serverHas(...grants: ExplorerContainerInfoGrant[]) {
    answer = async () => containerInfo(grants);
  }

  function makePanel(
    overrides: {
      containerId?: string;
      containerSyncStatus?: string | null;
      readModelRevision?: number;
      readModelScope?: object | null;
    } = {},
  ) {
    const element = panelElement(
      async () => true,
      READ_MODEL_WITH_GROUPS,
      async () => answer(),
    );
    return {
      ...element,
      props: {
        ...element.props,
        readModelRevision: 1,
        ...overrides,
      },
    };
  }

  async function openSharing(overrides: Parameters<typeof makePanel>[0] = {}) {
    const view = renderInfoPage(makePanel(overrides));
    await pass(0);
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));
    await pass(CONTAINER_INFO_REST_MS);
    return view;
  }

  async function reportChange() {
    act(() => engine.emitSlice("org-manager"));
    await pass(CONTAINER_INFO_COLLECT_MS);
  }

  test("switching from a granted user or group to an ungranted recipient or other subject type resets Permission to write", async () => {
    serverHas(grant("user-erin", "admin"), grant("group-Editors", "admin"));
    const view = await openSharing();

    // Granted group (admin) -> ungranted group (Writers): resets to write.
    pickOption(view, "Group", "Editors");
    expect(picked(view, "Permission")).toBe("admin");
    pickOption(view, "Group", "Writers");
    expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
    expect(picked(view, "Permission")).toBe("write");
    expect(shareIsOff(view)).toBe(false);

    // Change Permission on Erin (admin) -> pick ungranted Bob: resets to write.
    fireEvent.click(view.getByRole("button", { name: "Actions for Erin" }));
    fireEvent.click(view.getByRole("button", { name: "Change Permission" }));
    expect(picked(view, "User")).toBe("Erin");
    expect(picked(view, "Permission")).toBe("admin");
    pickOption(view, "User", "Bob");
    expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
    expect(picked(view, "Permission")).toBe("write");
    expect(shareIsOff(view)).toBe(false);

    // Granted user (admin) -> switch Share with to Group: resets to write.
    pickOption(view, "User", "Erin");
    expect(picked(view, "Permission")).toBe("admin");
    pickOption(view, "Share with", "Group");
    expect(picked(view, "Group")).toBe("Choose a group");
    expect(picked(view, "Permission")).toBe("write");
    expect(shareIsOff(view)).toBe(true);
  });

  test("an untouched edited permission tracks remote level changes and stays disabled until the user edits it", async () => {
    serverHas(grant("user-erin", "read"));
    const view = await openSharing();
    fireEvent.click(view.getByRole("button", { name: "Actions for Erin" }));
    fireEvent.click(view.getByRole("button", { name: "Change Permission" }));
    expect(picked(view, "Permission")).toBe("read");
    const updateButton = () =>
      view.getByRole("button", { name: "Update Permission" });
    expect(updateButton().hasAttribute("disabled")).toBe(true);

    // Another device raises Erin to admin while the field is untouched.
    serverHas(grant("user-erin", "admin"));
    await reportChange();
    expect(picked(view, "Permission")).toBe("admin");
    expect(updateButton().hasAttribute("disabled")).toBe(true);

    // Once the user chooses write, it stays enabled until a remote change matches it.
    pickOption(view, "Permission", "write");
    expect(updateButton().hasAttribute("disabled")).toBe(false);
    await pass(CONTAINER_INFO_REST_MS);
    serverHas(grant("user-erin", "write"));
    await reportChange();
    expect(picked(view, "Permission")).toBe("write");
    expect(updateButton().hasAttribute("disabled")).toBe(true);
  });

  for (const [label, field, granted] of [
    ["Erin", "User", grant("user-erin", "read")],
    ["Editors", "Group", grant("group-Editors", "read")],
  ] as const) {
    test(`a remote revoke while editing ${label} clears the pick instead of turning into a new share`, async () => {
      serverHas(granted);
      const view = await openSharing();
      fireEvent.click(
        view.getByRole("button", { name: `Actions for ${label}` }),
      );
      fireEvent.click(view.getByRole("button", { name: "Change Permission" }));
      pickOption(view, "Permission", "admin");
      expect(
        view
          .getByRole("button", { name: "Update Permission" })
          .hasAttribute("disabled"),
      ).toBe(false);

      // Remote revoke drops the grant mid-edit.
      serverHas();
      await reportChange();
      await waitFor(() => {
        expect(rows(view)).toEqual([]);
      });
      expect(picked(view, field)).toBe(`Choose a ${field.toLowerCase()}`);
      expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
      expect(shareIsOff(view)).toBe(true);

      // Re-granting later does not silently re-select the dropped recipient.
      await pass(CONTAINER_INFO_REST_MS);
      serverHas(granted);
      await reportChange();
      expect(picked(view, field)).toBe(`Choose a ${field.toLowerCase()}`);
      expect(shareIsOff(view)).toBe(true);
    });
  }

  test("switching to another folder resets the share draft back to its initial empty state", async () => {
    const scope = {};
    serverHas(grant("user-erin", "read"));
    const view = await openSharing({ readModelScope: scope });

    pickOption(view, "Share with", "User");
    pickOption(view, "User", "Erin");
    pickOption(view, "Permission", "admin");
    expect(
      view.getByRole("heading", { name: "Change Permission" }),
    ).toBeTruthy();

    view.rerender(
      makePanel({ containerId: "container-2", readModelScope: scope }),
    );
    await pass(0);
    fireEvent.click(view.getByRole("tab", { name: "Sharing" }));

    expect(picked(view, "Share with")).toBe("Group");
    expect(picked(view, "Group")).toBe("Choose a group");
    expect(picked(view, "Permission")).toBe("write");
    expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
    expect(shareIsOff(view)).toBe(true);
  });

  test("switching readModelScope resets the share draft while a sync refresh on the same folder keeps it", async () => {
    const scopeA = {};
    const scopeB = {};
    serverHas(grant("user-erin", "read"));
    const view = await openSharing({
      containerSyncStatus: "local-only",
      readModelScope: scopeA,
    });

    pickOption(view, "Share with", "User");
    pickOption(view, "User", "Bob");
    pickOption(view, "Permission", "admin");

    // A sync status refresh for the same folder and scope preserves the draft.
    view.rerender(
      makePanel({
        containerSyncStatus: "synced",
        readModelScope: scopeA,
      }),
    );
    await pass(0);
    expect(picked(view, "Share with")).toBe("User");
    expect(picked(view, "User")).toBe("Bob");
    expect(picked(view, "Permission")).toBe("admin");

    // Switching organization/identity scope resets the draft atomically.
    view.rerender(
      makePanel({
        containerSyncStatus: "synced",
        readModelScope: scopeB,
      }),
    );
    await pass(0);
    expect(picked(view, "Share with")).toBe("Group");
    expect(picked(view, "Group")).toBe("Choose a group");
    expect(picked(view, "Permission")).toBe("write");
    expect(view.getByRole("heading", { name: "New Share" })).toBeTruthy();
    expect(shareIsOff(view)).toBe(true);
  });
});
