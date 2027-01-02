import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import * as IdentityEngine from "../engine/useIdentityEngineClient";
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
  let runtime = runtimeIn({});
  const spies = [
    spyOn(engineWorkflows, "listEngineOrgSyncPauses").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    ),
    spyOn(engineWorkflows, "subscribeEngineOrgSyncPauses").mockImplementation(
      (_client, next) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    ),
    spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
      createMockEngineClient().client,
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      () => runtime,
    ),
  ];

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
    for (const spy of spies) spy.mockRestore();
  }
});
