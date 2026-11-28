import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { RuntimeSnapshot } from "./TearleadsProvider";
import * as TearleadsProvider from "./TearleadsProvider";
import { usePausedOrganizationIds } from "./usePausedOrganizationIds";

afterEach(() => cleanup());

function runtimeIn(domainScope: object): RuntimeSnapshot {
  return { state: { domainScope } } as unknown as RuntimeSnapshot;
}

test("clears paused IDs on scope change and drops out-of-order reads", async () => {
  const resolvers: Array<(ids: ReadonlySet<string>) => void> = [];
  let listener: (() => void) | undefined;
  const memberships = {
    loadPausedOrganizationIds: () =>
      new Promise<ReadonlySet<string>>((resolve) => {
        resolvers.push(resolve);
      }),
    subscribeToSyncPauses: (next: () => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };
  const tearleads = {
    organizations: { memberships },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;
  let runtime = runtimeIn({});
  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    tearleads,
  );
  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockImplementation(() => runtime);

  try {
    const { result, rerender } = renderHook(() => usePausedOrganizationIds());
    await waitFor(() => expect(resolvers).toHaveLength(1));

    // Trigger a newer read before the older read settles.
    act(() => listener?.());
    await waitFor(() => expect(resolvers).toHaveLength(2));

    await act(async () => {
      resolvers[1]?.(new Set(["org-new"]));
    });
    expect(result.current).toEqual(new Set(["org-new"]));

    // Out-of-order first read must not overwrite the newer pause set.
    await act(async () => {
      resolvers[0]?.(new Set(["org-stale"]));
    });
    expect(result.current).toEqual(new Set(["org-new"]));

    // Scope switch resets paused IDs immediately before the new read settles.
    runtime = runtimeIn({});
    rerender();
    await waitFor(() => expect(result.current.size).toBe(0));
  } finally {
    tearleadsSpy.mockRestore();
    runtimeSpy.mockRestore();
  }
});
