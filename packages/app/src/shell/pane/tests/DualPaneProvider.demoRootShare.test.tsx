import { afterEach, expect, test } from "bun:test";
import { cleanup, within } from "@testing-library/react";
import invariant from "invariant";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneUserId,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  openExplorer,
  selectSharedRoot,
  waitForExplorerNoteVisible,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  openMiniApp,
  renderSeededDemo,
  typeMiniAppNote,
} from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import { openSharedWithMe } from "../../../../test/helpers/dual-pane/dualPaneSharedWithMeKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { SHARED_WITH_ME_LABELS } from "../../../mini-apps/shared-with-me/labels";

const DEMO_ROOT_NOTE_TITLE = "Demo root note from Peer 1";

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "demo bootstrap grants Peer 2 read-only access to Peer 1's personal root without sharing Peer 2's root",
  async () => {
    useTestApiAppHandlers();
    const {
      leftPane,
      leftRuntime,
      rightEngineClient,
      rightPane,
      rightRuntime,
    } = await renderSeededDemo();
    const leftUserId = getPaneUserId(leftPane);
    const rightUserId = getPaneUserId(rightPane);
    const leftRootId = leftRuntime.session.containerId;
    const rightRootId = rightRuntime.session.containerId;
    invariant(
      leftRootId && rightRootId,
      "Expected both demo panes to have personal root containers.",
    );

    const [leftRootInfo, rightRootInfo] = await Promise.all([
      leftRuntime.containerContents.loadContainerInfo({
        containerId: leftRootId,
        remoteInfoMode: "always",
      }),
      rightRuntime.containerContents.loadContainerInfo({
        containerId: rightRootId,
        remoteInfoMode: "always",
      }),
    ]);

    expect(leftRootInfo.remoteInfo?.grants).toContainEqual(
      expect.objectContaining({
        accessLevel: "read",
        subjectId: rightUserId,
        subjectType: "user",
      }),
    );
    expect(
      rightRootInfo.remoteInfo?.grants.some(
        (grant) =>
          grant.subjectType === "user" && grant.subjectId === leftUserId,
      ),
    ).toBe(false);

    if (rightEngineClient) {
      await waitForCondition(
        async () => {
          const res = await rightEngineClient.dispatch({
            method: "listContainers",
          });
          return (
            res.kind === "containers" &&
            res.containers.some(
              (node) =>
                node.id === leftRootId && node.effectiveAccessLevel === "read",
            )
          );
        },
        "Peer 2 did not hydrate Peer 1's root container at read-only access.",
        20_000,
      );
    } else {
      const peer2Tree = rightRuntime.containerContents.openTree();
      await waitForCondition(
        () =>
          peer2Tree
            .getSnapshot()
            .nodes.some(
              (node) =>
                node.id === leftRootId && node.effectiveAccessLevel === "read",
            ),
        "Peer 2 did not hydrate Peer 1's root container at read-only access.",
        20_000,
      );
    }

    await openSharedWithMe(rightPane);
    await waitForCondition(
      () => {
        const text = rightPane.textContent ?? "";
        return (
          text.includes("Peer 1's Org") &&
          text.includes(SHARED_WITH_ME_LABELS.workspaceRoot) &&
          text.includes(SHARED_WITH_ME_LABELS.permissionRead)
        );
      },
      "Peer 2 Shared with Me did not list Peer 1's root with Read access.",
      20_000,
    );

    const baseline = capturePostShareSyncBaseline();
    const notesWindow = await openMiniApp(leftPane, "Notes");
    await typeMiniAppNote(notesWindow, DEMO_ROOT_NOTE_TITLE);
    await waitForNoPostShareSyncFailures([leftPane, rightPane], baseline);

    await openExplorer(rightPane);
    await selectSharedRoot(rightPane);
    await waitForExplorerNoteVisible(rightPane, DEMO_ROOT_NOTE_TITLE);
    // Peer 2 only holds read access on Peer 1's root, so the Explorer toolbar
    // keeps creation actions unavailable when browsing it.
    expect(
      within(rightPane).queryByRole("button", { name: "New Folder" }),
    ).toBeNull();
    await waitForNoPostShareSyncFailures([leftPane, rightPane], baseline);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS * 2,
);
