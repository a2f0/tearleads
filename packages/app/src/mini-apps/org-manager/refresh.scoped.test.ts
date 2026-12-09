import { expect, mock, test } from "bun:test";
import { createOrgManagerRequestGuard } from "./hooks/useOrgManagerRequestGuard";
import { loadAfterOptionalMutation, runScopedRefresher } from "./refresh";

test("scoped refresher applies and settles only the current request", async () => {
  const events: string[] = [];
  let current = true;
  const apply = mock((value: string) => events.push(`apply:${value}`));
  const setError = mock((error: string | null) =>
    events.push(`error:${error}`),
  );
  const setLoading = mock((loading: boolean) =>
    events.push(`loading:${loading}`),
  );
  const onSettled = mock(() => events.push("settled"));

  await runScopedRefresher({
    apply,
    beginRequest: () => () => current,
    load: async () => {
      events.push("load");
      return "value";
    },
    onSettled,
    requestKind: "grants",
    setError,
    setLoading,
  });

  expect(events).toEqual([
    "loading:true",
    "error:null",
    "load",
    "apply:value",
    "loading:false",
    "settled",
  ]);

  events.length = 0;
  current = true;
  await runScopedRefresher({
    apply,
    beginRequest: () => () => current,
    load: async () => {
      current = false;
      return "stale";
    },
    onSettled,
    requestKind: "grants",
    setError,
    setLoading,
  });
  expect(events).toEqual(["loading:true", "error:null"]);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(onSettled).toHaveBeenCalledTimes(1);
});

test("scoped refresher contains current errors and skips unavailable work", async () => {
  const setError = mock((_error: string | null) => {});
  const onUnavailable = mock(() => {});

  await runScopedRefresher({
    apply: () => {},
    beginRequest: () => () => true,
    load: async () => {
      throw new Error("failed");
    },
    requestKind: "userDetail",
    setError,
  });
  expect(setError).toHaveBeenNthCalledWith(1, null);
  expect(setError).toHaveBeenNthCalledWith(2, "failed");

  setError.mockClear();
  await runScopedRefresher({
    apply: () => {},
    beginRequest: () => () => true,
    load: null,
    onUnavailable,
    requestKind: "userDetail",
    setError,
  });
  expect(onUnavailable).toHaveBeenCalledTimes(1);
  expect(setError).not.toHaveBeenCalled();
});

test("a mutation's own post-commit read model replaces the second read", async () => {
  const loads: string[] = [];
  const actions = {
    loadDirectoryAndGroups: mock(async () => {
      loads.push("reconcile");
      return null;
    }),
    loadDirectoryAndGroupsAfterMutation: mock(async () => {
      loads.push("after-mutation");
      return null;
    }),
  };
  const result = (directoryAndGroups: null) => ({
    directoryAndGroups,
    receipt: {} as never,
  });

  // A purged projection (null) is still the mutation's answer: no re-read.
  await expect(
    loadAfterOptionalMutation(actions, {
      afterMutation: true,
      mutationResult: result(null),
    }),
  ).resolves.toBeNull();
  expect(loads).toEqual([]);
  // A declined reconcile (offline), no result, or a plain refresh reads.
  await loadAfterOptionalMutation(actions, {
    afterMutation: true,
    mutationResult: { directoryAndGroups: undefined },
  });
  await loadAfterOptionalMutation(actions, { afterMutation: true });
  await loadAfterOptionalMutation(actions, { mutationResult: result(null) });
  expect(loads).toEqual(["after-mutation", "after-mutation", "reconcile"]);
});

test("a quiet refresh superseding an in-flight managed refresh clears loading when it settles", async () => {
  const beginRequest = createOrgManagerRequestGuard();
  const loadingEvents: boolean[] = [];
  let loading = false;
  const setLoading = (next: boolean) => {
    loading = next;
    loadingEvents.push(next);
  };
  const applied: string[] = [];

  const firstLoad = Promise.withResolvers<string>();
  const secondLoad = Promise.withResolvers<string>();

  const firstPromise = runScopedRefresher({
    apply: (value) => applied.push(value),
    beginRequest,
    load: () => firstLoad.promise,
    requestKind: "userDetail",
    setError: () => undefined,
    setLoading,
  });
  expect(loading).toBe(true);

  // Quiet background refresh supersedes the initial managed refresh before it resolves.
  const secondPromise = runScopedRefresher({
    apply: (value) => applied.push(value),
    beginRequest,
    load: () => secondLoad.promise,
    options: { clearError: true, manageLoading: false },
    requestKind: "userDetail",
    setError: () => undefined,
    setLoading,
  });
  expect(loading).toBe(true);

  firstLoad.resolve("stale");
  await firstPromise;
  expect(loading).toBe(true);
  expect(applied).toEqual([]);

  secondLoad.resolve("fresh");
  await secondPromise;
  expect(loading).toBe(false);
  expect(applied).toEqual(["fresh"]);
  expect(loadingEvents).toEqual([true, false]);

  // A standalone quiet refresh when no managed refresh is pending never touches loading.
  loadingEvents.length = 0;
  await runScopedRefresher({
    apply: (value) => applied.push(value),
    beginRequest,
    load: async () => "quiet-only",
    options: { clearError: true, manageLoading: false },
    requestKind: "userDetail",
    setError: () => undefined,
    setLoading,
  });
  expect(loadingEvents).toEqual([]);
  expect(applied).toEqual(["fresh", "quiet-only"]);

  // An unavailable transition (`load: null`) superseding an in-flight managed
  // refresh also releases loading instead of leaving it stuck true.
  loadingEvents.length = 0;
  const thirdLoad = Promise.withResolvers<string>();
  const thirdPromise = runScopedRefresher({
    apply: (value) => applied.push(value),
    beginRequest,
    load: () => thirdLoad.promise,
    requestKind: "grants",
    setError: () => undefined,
    setLoading,
  });
  expect(loading).toBe(true);
  await runScopedRefresher<string>({
    apply: (value) => applied.push(value),
    beginRequest,
    load: null,
    requestKind: "grants",
    setError: () => undefined,
    setLoading,
  });
  expect(loading).toBe(false);
  expect(loadingEvents).toEqual([true, false]);
  thirdLoad.resolve("stale-after-unavailable");
  await thirdPromise;
  expect(applied).toEqual(["fresh", "quiet-only"]);
});
