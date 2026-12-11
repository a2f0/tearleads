import { expect, test } from "bun:test";
import type { RosterProfileBinding } from "./rosterProfileDisplayNames";
import {
  initialRosterProfileHydration,
  transitionRosterProfileHydration,
} from "./rosterProfileHydrationMachine";

const binding = (id: string) =>
  ({ canonicalLocalId: id, profileDocumentId: id }) as RosterProfileBinding;

// Exhaustive hydration/retry/busy transitions live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_org_contacts.rs`). This test exercises all 6 statuses and all 6
// event variants end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("rosterProfileHydrationMachine adapter covers every status, event, and binding array", () => {
  expect(initialRosterProfileHydration(false)).toEqual({ status: "disabled" });
  const idle = initialRosterProfileHydration(true);
  const first = [binding("a"), binding("b")];
  const latest = [binding("b")];

  // Empty profilesMissing from idle is a no-op.
  expect(
    transitionRosterProfileHydration(idle, {
      bindings: [],
      type: "profilesMissing",
    }),
  ).toBe(idle);

  const running = transitionRosterProfileHydration(idle, {
    bindings: first,
    type: "profilesMissing",
  });
  expect(running).toEqual({
    attempt: 0,
    bindings: first,
    containersChanged: false,
    status: "running",
  });
  expect(
    transitionRosterProfileHydration(running, {
      bindings: latest,
      type: "profilesMissing",
    }),
  ).toBe(running);

  // containerMissing without containersChanged -> awaitingContainer -> containersChanged -> running
  const awaiting = transitionRosterProfileHydration(running, {
    type: "containerMissing",
  });
  expect(awaiting).toEqual({ bindings: first, status: "awaitingContainer" });
  const resumed = transitionRosterProfileHydration(awaiting, {
    type: "containersChanged",
  });
  expect(resumed).toEqual({
    attempt: 0,
    bindings: first,
    containersChanged: false,
    status: "running",
  });

  // containersChanged while running records flag; busy -> waitingBusy -> busyPauseEnded -> running(attempt+1) -> finished -> done
  const flagged = transitionRosterProfileHydration(resumed, {
    type: "containersChanged",
  });
  expect(flagged).toEqual({
    attempt: 0,
    bindings: first,
    containersChanged: true,
    status: "running",
  });
  const busy = transitionRosterProfileHydration(flagged, {
    bindings: latest,
    type: "busy",
  });
  expect(busy).toEqual({ attempt: 0, bindings: latest, status: "waitingBusy" });
  const retried = transitionRosterProfileHydration(busy, {
    type: "busyPauseEnded",
  });
  expect(retried).toEqual({
    attempt: 1,
    bindings: latest,
    containersChanged: false,
    status: "running",
  });
  expect(
    transitionRosterProfileHydration(retried, { type: "finished" }),
  ).toEqual({ status: "done" });
});
