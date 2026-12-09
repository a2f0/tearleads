import { afterEach, expect, spyOn, test } from "bun:test";
import { createDomainScope, type Tearleads } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useDocumentSummaryPrimer } from "./useDocumentSummaryPrimer";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useDocumentSummaryPrimer keeps callback identity across unrelated runtime snapshot rotations", () => {
  const domainScope = createDomainScope();
  const execSql = (async () => ({
    rows: [],
  })) as unknown as TearleadsProvider.RuntimeSnapshot["infra"]["execSql"];
  let runtime = {
    auth: {
      organizationId: "org-1",
      userId: "user-1",
    },
    infra: {
      dbStatus: "ready",
      execSql,
    },
    state: {
      domainScope,
      events: [],
    },
  } as unknown as TearleadsProvider.RuntimeSnapshot;
  const sdk = {
    containerContents: {
      documentLinks: () => ({}),
    },
    runtime: {
      input: () => runtime,
    },
  } as unknown as Tearleads;

  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockImplementation(() => runtime);
  const sdkSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk);
  restorers.push(
    () => runtimeSpy.mockRestore(),
    () => sdkSpy.mockRestore(),
  );

  const view = renderHook(() => useDocumentSummaryPrimer());
  const firstPrimer = view.result.current;

  // Rotate runtime snapshot and state.events as happens on every WS event.
  runtime = {
    ...runtime,
    state: {
      ...runtime.state,
      events: [
        {
          containerIds: [],
          declarationId: "decl-1",
          type: "known_containers_ack",
        },
      ] as TearleadsProvider.RuntimeSnapshot["state"]["events"],
    },
  };
  view.rerender();
  expect(view.result.current).toBe(firstPrimer);

  // Changing organizationId rotates the primer so isCurrent checks the new org.
  runtime = {
    ...runtime,
    auth: {
      ...runtime.auth,
      organizationId: "org-2",
    },
  };
  view.rerender();
  expect(view.result.current).not.toBe(firstPrimer);
});
