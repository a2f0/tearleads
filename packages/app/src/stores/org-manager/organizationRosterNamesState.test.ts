import { expect, test } from "bun:test";
import {
  INACTIVE_ORGANIZATION_ROSTER_NAMES,
  type OrganizationDirectory,
  transitionOrganizationRosterNames,
} from "./organizationRosterNamesState";

const NAMES = new Map([["user-1", "Ada Lovelace"]]);
const DIRECTORY = { organizationId: "org-1" } as OrganizationDirectory;

// Exhaustive scope/load/failure coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_org_contacts.rs`). This test exercises all 4 statuses, all 3
// event variants, and null-directory / Map forwarding end-to-end through Rust.
test("organizationRosterNamesState adapter covers every status, event, and payload boundary", () => {
  const loading = transitionOrganizationRosterNames(
    INACTIVE_ORGANIZATION_ROSTER_NAMES,
    { scopeKey: "a", type: "scopeChanged" },
  );
  expect(loading).toEqual({ scopeKey: "a", status: "loading" });

  // Failed from loading transitions to failed; loaded(null) returns to loading while read model catches up.
  const failed = transitionOrganizationRosterNames(loading, {
    scopeKey: "a",
    type: "failed",
  });
  expect(failed).toEqual({ scopeKey: "a", status: "failed" });
  expect(
    transitionOrganizationRosterNames(failed, {
      directory: null,
      names: NAMES,
      scopeKey: "a",
      type: "loaded",
    }),
  ).toEqual({ scopeKey: "a", status: "loading" });

  const ready = transitionOrganizationRosterNames(loading, {
    directory: DIRECTORY,
    names: NAMES,
    scopeKey: "a",
    type: "loaded",
  });
  expect(ready).toEqual({
    directory: DIRECTORY,
    names: NAMES,
    scopeKey: "a",
    status: "ready",
  });
  // Failed while ready preserves ready identity; same scope is a no-op; null scope -> inactive.
  expect(
    transitionOrganizationRosterNames(ready, { scopeKey: "a", type: "failed" }),
  ).toBe(ready);
  expect(
    transitionOrganizationRosterNames(ready, {
      scopeKey: "a",
      type: "scopeChanged",
    }),
  ).toBe(ready);
  expect(
    transitionOrganizationRosterNames(ready, {
      scopeKey: null,
      type: "scopeChanged",
    }),
  ).toBe(INACTIVE_ORGANIZATION_ROSTER_NAMES);
});
