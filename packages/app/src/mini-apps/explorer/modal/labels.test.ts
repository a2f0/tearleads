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

const modalFixtures: ReadonlyArray<
  readonly [ExplorerModalState, string, string, string, string, string]
> = [
  [
    { mode: "create-child", nodeId: "container-1" },
    "Create",
    "Creating...",
    "Create Child Folder",
    "Failed to create child container.",
    "Failed to create child container:",
  ],
  [
    { mode: "rename", nodeId: "container-1" },
    "Rename",
    "Renaming...",
    "Rename Container",
    "Failed to rename container.",
    "Failed to rename container:",
  ],
  [
    { mode: "link-document", documentLocalId: "note-1" },
    "Link",
    "Linking...",
    "Link Document",
    "Failed to link document.",
    "Failed to link document:",
  ],
  [
    { mode: "move", nodeId: "container-1" },
    "Move",
    "Moving...",
    "Move Container",
    "Failed to move container.",
    "Failed to move container:",
  ],
  [
    { mode: "move-document", documentLocalId: "note-1" },
    "Move",
    "Moving...",
    "Move Document",
    "Failed to move document.",
    "Failed to move document:",
  ],
  [
    { mode: "share-peer", nodeId: "container-1" },
    "Share",
    "Sharing...",
    "Share Container",
    "Failed to share container with peer.",
    "Failed to share container with peer:",
  ],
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
  for (const [
    state,
    submitLabel,
    submittingLabel,
    title,
    error,
    log,
  ] of modalFixtures) {
    expect(getExplorerModalError(state.mode)).toBe(error);
    expect(getExplorerModalLog(state.mode)).toBe(log);
    expect(getExplorerModalTitle(state)).toBe(title);
    expect(getExplorerModalSubmitLabel(state, false)).toBe(submitLabel);
    expect(getExplorerModalSubmitLabel(state, true)).toBe(submittingLabel);
  }
});

test("submit disabled state enforces mode-specific requirements", () => {
  const submitDisabled = (
    overrides: Partial<Parameters<typeof isExplorerModalSubmitDisabled>[0]>,
  ) =>
    isExplorerModalSubmitDisabled({
      draftName: "",
      draftTargetContainerId: "",
      isSubmittingModal: false,
      modalState: { mode: "rename", nodeId: "container-1" },
      peerUserId: null,
      ...overrides,
    });

  const cases: ReadonlyArray<
    readonly [
      Partial<Parameters<typeof isExplorerModalSubmitDisabled>[0]>,
      boolean,
    ]
  > = [
    [
      {
        draftName: "Child",
        isSubmittingModal: true,
        modalState: { mode: "create-child", nodeId: "container-1" },
      },
      true,
    ],
    [{ draftName: "   " }, true],
    [{ draftName: "Renamed" }, false],
    [{ modalState: { mode: "purge", nodeId: "container-1" } }, false],
    [{ modalState: { mode: "move", nodeId: "container-1" } }, true],
    [
      {
        draftTargetContainerId: "target-container",
        modalState: { mode: "move-document", documentLocalId: "note-1" },
      },
      false,
    ],
    [{ modalState: { mode: "share-peer", nodeId: "container-1" } }, true],
    [
      {
        modalState: { mode: "share-peer", nodeId: "container-1" },
        peerUserId: "peer-user",
      },
      false,
    ],
  ];

  for (const [input, expected] of cases) {
    expect(submitDisabled(input)).toBe(expected);
  }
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
