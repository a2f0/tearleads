import { expect, test } from "bun:test";
import {
  EMPTY_ORGANIZATION_SYNC_PAUSE_MAP,
  selectPausedOrganizationIds,
  selectPendingResumeResets,
  transitionOrganizationSyncPauseMap,
} from "./organizationSyncPauseStateMachine";

test("loaded gives paused precedence when an organization appears in both persisted tables", () => {
  const state = transitionOrganizationSyncPauseMap(
    EMPTY_ORGANIZATION_SYNC_PAUSE_MAP,
    {
      paused: new Set(["org-both", "org-paused"]),
      resumeResets: new Map([
        ["org-both", "stale-nonce"],
        ["org-resumed", "nonce-1"],
      ]),
      type: "loaded",
    },
  );
  expect([...selectPausedOrganizationIds(state)].sort()).toEqual([
    "org-both",
    "org-paused",
  ]);
  expect([...selectPendingResumeResets(state).entries()]).toEqual([
    ["org-resumed", "nonce-1"],
  ]);
});

test("replaced moves organizations between paused and resumeOwed and cleared checks nonces", () => {
  const paused = transitionOrganizationSyncPauseMap(
    EMPTY_ORGANIZATION_SYNC_PAUSE_MAP,
    { paused: ["org-a"], resumed: [], type: "replaced" },
  );
  const resumed = transitionOrganizationSyncPauseMap(paused, {
    paused: [],
    resumed: [{ organizationId: "org-a", resumeNonce: "nonce-1" }],
    type: "replaced",
  });
  expect(selectPausedOrganizationIds(resumed).size).toBe(0);
  expect(selectPendingResumeResets(resumed).get("org-a")).toBe("nonce-1");

  // Mismatched nonce leaves the entry untouched.
  const afterMismatch = transitionOrganizationSyncPauseMap(resumed, {
    expectedResets: new Map([["org-a", "old-nonce"]]),
    type: "cleared",
  });
  expect(selectPendingResumeResets(afterMismatch).get("org-a")).toBe("nonce-1");

  // Re-pausing cancels resumeOwed.
  const repaused = transitionOrganizationSyncPauseMap(afterMismatch, {
    paused: ["org-a"],
    resumed: [],
    type: "replaced",
  });
  expect(selectPausedOrganizationIds(repaused).has("org-a")).toBe(true);
  expect(selectPendingResumeResets(repaused).size).toBe(0);

  // Matching nonce clears resumeOwed.
  const cleared = transitionOrganizationSyncPauseMap(afterMismatch, {
    expectedResets: new Map([["org-a", "nonce-1"]]),
    type: "cleared",
  });
  expect(selectPendingResumeResets(cleared).size).toBe(0);
});
