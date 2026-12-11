import { expect, test } from "bun:test";
import type { RosterProfileBinding } from "./rosterProfileDisplayNames";
import {
  initialRosterProfileHydration,
  transitionRosterProfileHydration,
} from "./rosterProfileHydrationMachine";

const binding = (id: string) =>
  ({ canonicalLocalId: id, profileDocumentId: id }) as RosterProfileBinding;

// Exhaustive hydration/retry/busy transitions live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_org_contacts.rs`). This test checks initializers and JS binding arrays.
test("rosterProfileHydrationMachine adapter initializes by role and carries binding arrays", () => {
  expect(initialRosterProfileHydration(false)).toEqual({ status: "disabled" });
  const idle = initialRosterProfileHydration(true);
  const first = [binding("a"), binding("b")];
  const latest = [binding("b")];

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

  const busy = transitionRosterProfileHydration(running, {
    bindings: latest,
    type: "busy",
  });
  expect(busy).toEqual({ attempt: 0, bindings: latest, status: "waitingBusy" });
  expect(
    transitionRosterProfileHydration(busy, { type: "busyPauseEnded" }),
  ).toEqual({
    attempt: 1,
    bindings: latest,
    containersChanged: false,
    status: "running",
  });
});
