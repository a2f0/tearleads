import { expect, test } from "bun:test";
import type { OpenPolicyHistoryRoute } from "../hooks/useOrgManagerRoute";
import type { OrgManagerPolicyHistoryRoute } from "../routes";
import { selectPolicyHistoryTab } from "./selectPolicyHistoryTab";

const LIST = { stateHash: null };
const VERSION = { stateHash: "state-1" };

function selectTab(
  policyHistoryRoute: OrgManagerPolicyHistoryRoute | null,
  selected: boolean,
) {
  const opened: Parameters<OpenPolicyHistoryRoute>[] = [];
  selectPolicyHistoryTab({
    openPolicyHistoryRoute: (...args) => opened.push(args),
    policyHistoryRoute,
    selected,
  });
  return opened;
}

test("switching tabs replaces the route, so Back leaves the page", () => {
  expect(selectTab(null, true)).toEqual([[LIST, { replace: true }]]);
  expect(selectTab(LIST, false)).toEqual([[null, { replace: true }]]);
});

test("leaving an open version is a step Back returns from", () => {
  expect(selectTab(VERSION, true)).toEqual([[LIST, { replace: false }]]);
  expect(selectTab(VERSION, false)).toEqual([[null, { replace: false }]]);
});

test("moving between other tabs leaves the route alone", () => {
  expect(selectTab(null, false)).toEqual([]);
});
