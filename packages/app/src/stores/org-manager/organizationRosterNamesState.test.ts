import { expect, test } from "bun:test";
import {
  INACTIVE_ORGANIZATION_ROSTER_NAMES,
  type OrganizationDirectory,
  transitionOrganizationRosterNames,
} from "./organizationRosterNamesState";

const NAMES = new Map([["user-1", "Ada Lovelace"]]);
const DIRECTORY = { organizationId: "org-1" } as OrganizationDirectory;

// Exhaustive scope/load/failure coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_org_contacts.rs`). This test checks JS Map/directory forwarding.
test("organizationRosterNamesState adapter forwards directory/names payloads and preserves no-op identity", () => {
  const loading = transitionOrganizationRosterNames(
    INACTIVE_ORGANIZATION_ROSTER_NAMES,
    { scopeKey: "a", type: "scopeChanged" },
  );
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
