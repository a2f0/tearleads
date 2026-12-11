import { expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { openReadyContainerTree } from "./contactsContainer";

function createFakeSdk(liveHydrationStatus: () => "retired" | "ready") {
  let snapshotCalls = 0;
  const tree = {
    getSnapshot: () => {
      snapshotCalls += 1;
      return { nodes: [], ready: false };
    },
    refreshLocalContainers: async () => undefined,
    updateRuntime: () => undefined,
  };
  const runtime = {
    auth: {
      isAuthenticated: false,
      organizationId: null,
    },
    liveHydrationStatus,
  };
  const sdk = {
    containerContents: {
      openTree: () => tree,
      workflowRuntime: () => runtime,
    },
  } as unknown as Tearleads;
  return { getSnapshotCalls: () => snapshotCalls, runtime, sdk };
}

test("openReadyContainerTree rejects promptly when the captured scope retires while waiting for readiness", async () => {
  let retired = false;
  const { getSnapshotCalls, runtime, sdk } = createFakeSdk(() =>
    retired ? "retired" : "ready",
  );
  const scope = {
    assertCurrent() {
      if (retired) {
        throw new Error("The Continuity writer scope changed.");
      }
    },
    runtime: runtime as unknown as ReturnType<
      Tearleads["containerContents"]["workflowRuntime"]
    >,
    stillCurrent: () => !retired,
  };

  setTimeout(() => {
    retired = true;
  }, 20);

  const startedAt = Date.now();
  await expect(openReadyContainerTree(sdk, scope)).rejects.toThrow(
    "The Continuity writer scope changed.",
  );
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  const callsAfterReject = getSnapshotCalls();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(getSnapshotCalls()).toBe(callsAfterReject);
});

test("openReadyContainerTree rejects immediately when the abort signal fires while waiting for readiness", async () => {
  const { getSnapshotCalls, runtime, sdk } = createFakeSdk(() => "ready");
  const scope = {
    assertCurrent() {},
    runtime: runtime as unknown as ReturnType<
      Tearleads["containerContents"]["workflowRuntime"]
    >,
    stillCurrent: () => true,
  };
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort();
  }, 20);

  const startedAt = Date.now();
  let caught: unknown = null;
  try {
    await openReadyContainerTree(sdk, scope, controller.signal);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DOMException);
  expect((caught as DOMException).name).toBe("AbortError");
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  const callsAfterReject = getSnapshotCalls();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(getSnapshotCalls()).toBe(callsAfterReject);
});
