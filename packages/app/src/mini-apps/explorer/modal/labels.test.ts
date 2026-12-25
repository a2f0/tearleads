import { expect, test } from "bun:test";
import { ContainerPathTooDeepError } from "@tearleads/client-sdk";
import { EngineRemoteWorkflowError } from "@tearleads/client-sdk/engine-workflows";
import { EXPLORER_LABELS } from "../labels";
import {
  getExplorerModalError,
  getExplorerModalLog,
  getExplorerModalSubmitLabel,
  getExplorerModalTitle,
  isExplorerModalSubmitDisabled,
} from "./labels";
import type { ExplorerModalState } from "./types";

const modalFixtures: ReadonlyArray<{
  error: string;
  log: string;
  state: ExplorerModalState;
  submitLabel: string;
  submittingLabel: string;
  title: string;
}> = [
  {
    error: "Failed to create child container.",
    log: "Failed to create child container:",
    state: { mode: "create-child", nodeId: "container-1" },
    submitLabel: "Create",
    submittingLabel: "Creating...",
    title: "Create Child Folder",
  },
  {
    error: "Failed to rename container.",
    log: "Failed to rename container:",
    state: { mode: "rename", nodeId: "container-1" },
    submitLabel: "Rename",
    submittingLabel: "Renaming...",
    title: "Rename Container",
  },
  {
    error: "Failed to link document.",
    log: "Failed to link document:",
    state: { mode: "link-document", documentLocalId: "note-1" },
    submitLabel: "Link",
    submittingLabel: "Linking...",
    title: "Link Document",
  },
  {
    error: "Failed to move container.",
    log: "Failed to move container:",
    state: { mode: "move", nodeId: "container-1" },
    submitLabel: "Move",
    submittingLabel: "Moving...",
    title: "Move Container",
  },
  {
    error: "Failed to move document.",
    log: "Failed to move document:",
    state: { mode: "move-document", documentLocalId: "note-1" },
    submitLabel: "Move",
    submittingLabel: "Moving...",
    title: "Move Document",
  },
  {
    error: "Failed to share container with peer.",
    log: "Failed to share container with peer:",
    state: { mode: "share-peer", nodeId: "container-1" },
    submitLabel: "Share",
    submittingLabel: "Sharing...",
    title: "Share Container",
  },
];

test("a share that fails says why, if there is something to do about it", () => {
  const refusal = (errorCode: string) =>
    new EngineRemoteWorkflowError("HTTP 503", {
      errorCode,
      operation: "share",
    });
  expect(
    getExplorerModalError("share-peer", refusal("folder_key_not_renewed")),
  ).toBe(EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey);
  expect(
    getExplorerModalError("share-peer", refusal("payment_required")),
  ).toContain("needs a subscription");
  // The reasons are about sharing, so no other dialog shows them.
  expect(getExplorerModalError("move", refusal("payment_required"))).toBe(
    "Failed to move container.",
  );
  expect(getExplorerModalError("share-peer", refusal("anything_else"))).toBe(
    "Failed to share container with peer.",
  );
});

test("modal labels cover every explorer modal mode", () => {
  for (const fixture of modalFixtures) {
    expect(getExplorerModalError(fixture.state.mode)).toBe(fixture.error);
    expect(getExplorerModalLog(fixture.state.mode)).toBe(fixture.log);
    expect(getExplorerModalTitle(fixture.state)).toBe(fixture.title);
    expect(getExplorerModalSubmitLabel(fixture.state, false)).toBe(
      fixture.submitLabel,
    );
    expect(getExplorerModalSubmitLabel(fixture.state, true)).toBe(
      fixture.submittingLabel,
    );
  }
});

test("submit disabled state enforces mode-specific requirements", () => {
  expect(
    isExplorerModalSubmitDisabled({
      draftName: "Child",
      draftTargetContainerId: "",
      isSubmittingModal: true,
      modalState: { mode: "create-child", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(true);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "   ",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "rename", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(true);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "Renamed",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "rename", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(false);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "purge", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(false);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "move", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(true);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "target-container",
      isSubmittingModal: false,
      modalState: { mode: "move-document", documentLocalId: "note-1" },
      peerUserId: null,
    }),
  ).toBe(false);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "share-peer", nodeId: "container-1" },
      peerUserId: null,
    }),
  ).toBe(true);

  expect(
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "share-peer", nodeId: "container-1" },
      peerUserId: "peer-user",
    }),
  ).toBe(false);
});

test("a path-length refusal names the reason instead of the generic failure", () => {
  const refusal = new ContainerPathTooDeepError();
  expect(getExplorerModalError("move", refusal)).toBe(
    "This folder would be nested too deeply.",
  );
  expect(getExplorerModalError("create-child", refusal)).toBe(
    "This folder would be nested too deeply.",
  );
  expect(getExplorerModalError("move", new Error("offline"))).toBe(
    "Failed to move container.",
  );
});

test("discard-local-document modal distinguishes local edits from local copy", () => {
  const localEdits: ExplorerModalState = {
    discardKind: "local-edits",
    documentLocalId: "doc-1",
    mode: "discard-local-document",
  };
  const localCopy: ExplorerModalState = {
    discardKind: "local-copy",
    documentLocalId: "doc-2",
    mode: "discard-local-document",
  };

  expect(getExplorerModalTitle(localEdits)).toBe("Discard local edits?");
  expect(getExplorerModalSubmitLabel(localEdits, false)).toBe(
    "Discard local edits",
  );
  expect(getExplorerModalTitle(localCopy)).toBe("Discard local copy?");
  expect(getExplorerModalSubmitLabel(localCopy, false)).toBe(
    "Discard local copy",
  );
});
