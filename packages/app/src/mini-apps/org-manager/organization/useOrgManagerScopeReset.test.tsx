import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { useOrgManagerScopeReset } from "./useOrgManagerScopeReset";

afterEach(() => cleanup());

interface Scope {
  readonly organizationId: string | null;
  readonly scopeKey: string;
}

function createScopeResetHarness(
  initialProps: Scope = { organizationId: "org-a", scopeKey: "scope-a" },
) {
  const calls: string[] = [];
  const record = (name: string) => () => {
    calls.push(name);
  };
  const view = renderHook(
    ({ organizationId, scopeKey }: Scope) =>
      useOrgManagerScopeReset({
        closeContextMenu: record("closeContextMenu"),
        closeOrganizationDetails: record("closeOrganizationDetails"),
        organizationId,
        resetDirectoryState: record("resetDirectoryState"),
        scopeKey,
        setError: record("setError"),
        setGrants: record("setGrants"),
        setLoading: record("setLoading"),
        setLoadingUserDetail: record("setLoadingUserDetail"),
        setMutating: record("setMutating"),
        setOrganizationPolicyHistory: record("setOrganizationPolicyHistory"),
      }),
    { initialProps },
  );
  return { calls, view };
}

test("a scope change releases busy flags an abandoned refresh left set", () => {
  const { calls, view } = createScopeResetHarness();
  expect(calls).toEqual([]);

  view.rerender({ organizationId: "org-a", scopeKey: "scope-b" });

  expect(calls).toContain("setLoading");
  expect(calls).toContain("setLoadingUserDetail");
  expect(calls).toContain("setMutating");
  expect(calls).toContain("resetDirectoryState");
});

test("an unchanged scope never resets view state", () => {
  const { calls, view } = createScopeResetHarness();
  view.rerender({ organizationId: "org-a", scopeKey: "scope-a" });
  expect(calls).toEqual([]);
});

test("what a link opened stays open while its organization starts", () => {
  const { calls, view } = createScopeResetHarness({
    organizationId: null,
    scopeKey: "signed-out",
  });

  view.rerender({ organizationId: "org-a", scopeKey: "database-opening" });
  view.rerender({ organizationId: "org-a", scopeKey: "database-ready" });

  expect(calls).toContain("resetDirectoryState");
  expect(calls).not.toContain("closeOrganizationDetails");
});

test.each([
  ["another organization", "org-b"],
  ["no organization", null],
])(
  "changing to %s closes what the last one had open",
  (_name, organizationId) => {
    const { calls, view } = createScopeResetHarness();
    view.rerender({ organizationId, scopeKey: "scope-b" });
    expect(calls).toContain("closeOrganizationDetails");
  },
);
