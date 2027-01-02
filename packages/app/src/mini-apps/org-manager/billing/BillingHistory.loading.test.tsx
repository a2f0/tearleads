import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/engine/mockEngineClient";
import { createBillingHistoryEntryFixture } from "../../../../test/helpers/org-manager/billingFixtures";
import { createBillingSpyScope } from "../../../../test/helpers/org-manager/billingTestHarness";
import { undoAfterEach } from "../../../../test/helpers/undoAfterEach";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { ORG_MANAGER_LABELS } from "../labels";
import { useBillingHistory } from "./useBillingHistory";

const restores = undoAfterEach();
const spyScope = createBillingSpyScope();
afterEach(() => spyScope.restore());

const ENTRIES = [createBillingHistoryEntryFixture()];
const LOADING = { entries: null, error: null, loading: true };
const LOADED = { entries: ENTRIES, error: null, loading: false };
const NOTHING = { entries: null, error: null, loading: false };
const FAILED = {
  entries: null,
  error: ORG_MANAGER_LABELS.failedLoadBillingHistory,
  loading: false,
};

test.each([
  [true, 1],
  [false, 0],
])(
  "a failed load shows an error, reported only online (%p)",
  async (online, reports) => {
    const failure = new TypeError("Failed to fetch");
    const logged = spyScope.stubOrganizations(
      { loadBillingHistory: () => Promise.reject(failure) },
      online,
    );
    const { result } = renderHook(() => useBillingHistory("org-1", true));

    await waitFor(() => expect(result.current).toEqual(FAILED));
    // The original Error reaches diagnostics alongside the user-facing label.
    expect(logged).toEqual(
      Array(reports).fill(["Failed to load billing history", failure]),
    );
  },
);

test("the rows stay on screen while a billing refresh loads them again", async () => {
  const loads: (() => void)[] = [];
  spyScope.stubOrganizations({
    loadBillingHistory: () =>
      new Promise((resolve) => {
        loads.push(() =>
          resolve({ entries: ENTRIES, organizationId: "org-1" }),
        );
      }),
  });
  const shown: ReturnType<typeof useBillingHistory>[] = [];
  const { rerender } = renderHook(
    ({ refresh }) => {
      shown.push(useBillingHistory("org-1", true, refresh));
    },
    { initialProps: { refresh: 1 } },
  );
  // From the first frame on, so that the panel never flashes an empty history.
  expect(shown.at(0)).toEqual(LOADING);
  expect(shown.at(-1)).toEqual(LOADING);
  await act(async () => loads[0]?.());
  expect(shown.at(-1)).toEqual(LOADED);

  const before = shown.length;
  rerender({ refresh: 2 });
  expect(loads).toHaveLength(2);
  for (const history of shown.slice(before)) expect(history).toEqual(LOADED);
});

test("the history is read again through the engine once it runs", async () => {
  spyScope.stubOrganizations({
    loadBillingHistory: () =>
      Promise.resolve({ entries: [], organizationId: "org-1" }),
  });
  const engine = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(null);
  const { client } = createMockEngineClient();
  const load = spyOn(
    engineWorkflows,
    "loadEngineBillingHistory",
  ).mockResolvedValue({ entries: ENTRIES, organizationId: "org-1" });
  restores.push(engine, load);
  const { rerender, result } = renderHook(() =>
    useBillingHistory("org-1", true),
  );
  await waitFor(() => expect(result.current.entries).toEqual([]));

  engine.mockReturnValue(client);
  rerender();
  await waitFor(() => expect(result.current).toEqual(LOADED));
  expect(load.mock.calls).toEqual([[client, "org-1"]]);
});

test("another organization's history is never shown", async () => {
  spyScope.stubOrganizations({
    loadBillingHistory: () =>
      Promise.resolve({ entries: ENTRIES, organizationId: "org-2" }),
  });
  const { result } = renderHook(() => useBillingHistory("org-1", true));

  await waitFor(() => expect(result.current).toEqual(FAILED));
});

test("turning the history off ends a load that never answered", () => {
  spyScope.stubOrganizations({
    loadBillingHistory: () => new Promise(() => undefined),
  });
  const { rerender, result } = renderHook(
    ({ enabled }) => useBillingHistory("org-1", enabled),
    { initialProps: { enabled: true } },
  );
  expect(result.current).toEqual(LOADING);

  rerender({ enabled: false });
  expect(result.current).toEqual(NOTHING);
});
