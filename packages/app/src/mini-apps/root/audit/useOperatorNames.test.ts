import { expect, test } from "bun:test";
import type { OrganizationRosterNamesState } from "../../../stores/org-manager/organizationRosterNamesState";
import { describeOperatorNames } from "./useOperatorNames";

const names = new Map([["user-1", "Ada Lovelace"]]);
const ready: OrganizationRosterNamesState = {
  directory: null,
  names,
  scopeKey: "scope",
  status: "ready",
};

test("names come only from the operator organization's own roster", () => {
  expect(
    describeOperatorNames({
      operatorOrganizationId: null,
      roster: ready,
      signedInOrganizationId: "operator",
    }),
  ).toEqual({ status: "unknown" });
  expect(
    describeOperatorNames({
      operatorOrganizationId: "operator",
      roster: ready,
      signedInOrganizationId: "customer",
    }),
  ).toEqual({ status: "otherOrganization" });
  expect(
    describeOperatorNames({
      operatorOrganizationId: "operator",
      roster: ready,
      signedInOrganizationId: "operator",
    }),
  ).toEqual({ names, status: "named" });
});

test("the roster's load state carries through while signed in to it", () => {
  const signedIn = {
    operatorOrganizationId: "operator",
    signedInOrganizationId: "operator",
  };
  expect(
    describeOperatorNames({
      ...signedIn,
      roster: { scopeKey: "scope", status: "loading" },
    }),
  ).toEqual({ status: "loading" });
  expect(
    describeOperatorNames({ ...signedIn, roster: { status: "inactive" } }),
  ).toEqual({ status: "loading" });
  expect(
    describeOperatorNames({
      ...signedIn,
      roster: { scopeKey: "scope", status: "failed" },
    }),
  ).toEqual({ status: "failed" });
});
