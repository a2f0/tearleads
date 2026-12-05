import { expect, test } from "bun:test";
import {
  INACTIVE_ORGANIZATION_ROSTER_NAMES,
  type OrganizationDirectory,
  type OrganizationRosterNamesState,
  transitionOrganizationRosterNames,
} from "./organizationRosterNamesState";

const names = new Map([["user-1", "Ada Lovelace"]]);
const directory = { organizationId: "org-1" } as OrganizationDirectory;

function ready(scopeKey: string): OrganizationRosterNamesState {
  return { directory, names, scopeKey, status: "ready" };
}

test("a new scope loads, and leaving every scope is inactive", () => {
  expect(
    transitionOrganizationRosterNames(INACTIVE_ORGANIZATION_ROSTER_NAMES, {
      scopeKey: "a",
      type: "scopeChanged",
    }),
  ).toEqual({ scopeKey: "a", status: "loading" });
  expect(
    transitionOrganizationRosterNames(ready("a"), {
      scopeKey: "b",
      type: "scopeChanged",
    }),
  ).toEqual({ scopeKey: "b", status: "loading" });
  expect(
    transitionOrganizationRosterNames(ready("a"), {
      scopeKey: null,
      type: "scopeChanged",
    }),
  ).toBe(INACTIVE_ORGANIZATION_ROSTER_NAMES);
});

test("the same scope keeps its roster while a reload is pending", () => {
  const state = ready("a");
  expect(
    transitionOrganizationRosterNames(state, {
      scopeKey: "a",
      type: "scopeChanged",
    }),
  ).toBe(state);
});

test("only a load for the current scope lands", () => {
  const loading: OrganizationRosterNamesState = {
    scopeKey: "b",
    status: "loading",
  };
  expect(
    transitionOrganizationRosterNames(loading, {
      directory,
      names,
      scopeKey: "a",
      type: "loaded",
    }),
  ).toBe(loading);
  expect(
    transitionOrganizationRosterNames(INACTIVE_ORGANIZATION_ROSTER_NAMES, {
      directory,
      names,
      scopeKey: "a",
      type: "loaded",
    }),
  ).toBe(INACTIVE_ORGANIZATION_ROSTER_NAMES);
  expect(
    transitionOrganizationRosterNames(loading, {
      directory,
      names,
      scopeKey: "b",
      type: "loaded",
    }),
  ).toEqual(ready("b"));
});

test("a load that finds no directory yet keeps loading, and a later failure is failed", () => {
  const loading: OrganizationRosterNamesState = {
    scopeKey: "a",
    status: "loading",
  };
  const waiting = transitionOrganizationRosterNames(loading, {
    directory: null,
    names: new Map(),
    scopeKey: "a",
    type: "loaded",
  });
  expect(waiting).toEqual(loading);
  expect(
    transitionOrganizationRosterNames(waiting, {
      scopeKey: "a",
      type: "failed",
    }),
  ).toEqual({ scopeKey: "a", status: "failed" });
  // A roster already shown is dropped once the projection is another's.
  expect(
    transitionOrganizationRosterNames(ready("a"), {
      directory: null,
      names: new Map(),
      scopeKey: "a",
      type: "loaded",
    }),
  ).toEqual(loading);
});

test("a failed first load is failed, and a failed reload keeps the roster", () => {
  const failed = transitionOrganizationRosterNames(
    { scopeKey: "a", status: "loading" },
    { scopeKey: "a", type: "failed" },
  );
  expect(failed).toEqual({ scopeKey: "a", status: "failed" });
  const state = ready("a");
  expect(
    transitionOrganizationRosterNames(state, { scopeKey: "a", type: "failed" }),
  ).toBe(state);
  expect(
    transitionOrganizationRosterNames(failed, {
      directory,
      names,
      scopeKey: "a",
      type: "loaded",
    }),
  ).toEqual(ready("a"));
});
