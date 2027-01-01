import { afterEach, expect, jest, test } from "bun:test";
import {
  type ContainerContentsStore,
  createDomainScope,
  type Tearleads,
} from "@tearleads/client-sdk";
import { DATABASE_BUSY_RUN_LIMIT } from "@tearleads/client-sdk/sqlite";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  bootstrapInput,
  controlledRuns,
  renderController,
} from "./systemBootstrapController.testFixtures";
import type { SystemBootstrapRunInput } from "./systemBootstrapRun";
import { useSystemBootstrapController } from "./useSystemBootstrapController";

afterEach(() => cleanup());

test("a run superseded by a missing input settles to waiting", async () => {
  const { runBootstrap, runs } = controlledRuns();
  const inputA = bootstrapInput("a");
  const { rerender, result } = renderController(runBootstrap, {
    bootstrapInput: inputA,
    enabled: true,
  });
  await waitFor(() => expect(runs).toHaveLength(1));
  expect(result.current.status).toBe("running");
  expect(result.current.isBootstrapping).toBe(true);

  // The prerequisites disappear while the run is in flight (e.g. the store
  // stops being ready); the run's result no longer applies to anything.
  rerender({ bootstrapInput: null, enabled: true });
  expect(result.current.status).toBe("running");
  await act(async () => {
    runs[0]?.resolve("complete");
  });

  // Before the machine, the state stayed "running" (and the gate blocked)
  // until some later input arrived.
  expect(result.current.status).toBe("waiting");
  expect(result.current.isBootstrapping).toBe(false);
});

test("a run from before a reset cannot finish the newer run", async () => {
  const { runBootstrap, runs } = controlledRuns();
  const { rerender, result } = renderController(runBootstrap, {
    bootstrapInput: bootstrapInput("a"),
    enabled: true,
  });
  await waitFor(() => expect(runs).toHaveLength(1));

  rerender({ bootstrapInput: null, enabled: false });
  expect(result.current.status).toBe("idle");
  const inputB = bootstrapInput("b");
  rerender({ bootstrapInput: inputB, enabled: true });

  await act(async () => {
    runs[0]?.resolve("complete");
  });
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(runs[1]?.input).toBe(inputB);
  expect(result.current.status).toBe("running");

  await act(async () => {
    runs[1]?.resolve("complete");
  });
  expect(result.current.status).toBe("ready");
});

test("a replacement input re-runs instead of keeping the first result", async () => {
  const { runBootstrap, runs } = controlledRuns();
  const { rerender, result } = renderController(runBootstrap, {
    bootstrapInput: bootstrapInput("a"),
    enabled: true,
  });
  await waitFor(() => expect(runs).toHaveLength(1));

  rerender({ bootstrapInput: bootstrapInput("b"), enabled: true });
  await act(async () => {
    runs[0]?.resolve("complete");
  });
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(result.current.status).toBe("running");

  await act(async () => {
    runs[1]?.resolve("incomplete");
  });
  expect(result.current.status).toBe("waiting");
});

test("Strict Mode's mount, unmount, mount still finishes the run", async () => {
  const { runBootstrap, runs } = controlledRuns();
  const { result } = renderController(
    runBootstrap,
    { bootstrapInput: bootstrapInput("a"), enabled: true },
    { strict: true },
  );
  await waitFor(() => expect(runs.length).toBeGreaterThan(0));

  await act(async () => {
    for (const run of runs) run.resolve("complete");
  });
  // The remount joins the in-flight run instead of starting a second one.
  expect(runs).toHaveLength(1);
  expect(result.current.status).toBe("ready");
  expect(result.current.error).toBeNull();
});

test.each([false, true])(
  "a missing-input epoch (enabled=%s) cannot complete after restoring the identical input",
  async (enabledWhileMissing) => {
    const f = controlledRuns();
    const original = bootstrapInput("same-target");
    const view = renderController(f.runBootstrap, {
      bootstrapInput: original,
      enabled: true,
    });
    try {
      await waitFor(() => expect(f.runs).toHaveLength(1));
      await act(async () =>
        view.rerender({ bootstrapInput: null, enabled: enabledWhileMissing }),
      );
      expect(view.result.current.status).toBe(
        enabledWhileMissing ? "running" : "idle",
      );
      await act(async () =>
        view.rerender({ bootstrapInput: original, enabled: true }),
      );
      expect(f.runs).toHaveLength(1);
      await act(async () => f.runs[0]?.resolve("complete"));
      expect(f.runs).toHaveLength(2);
      expect(f.runs[1]?.input).toBe(original);
      expect(view.result.current.status).toBe("running");
      await act(async () => f.runs[1]?.resolve("complete"));
      expect(view.result.current.status).toBe("ready");
    } finally {
      view.unmount();
      await f.close();
    }
  },
);

type OwnershipReplacement = "SDK" | "domain" | "container store";

function replaceBootstrapOwnership(
  input: SystemBootstrapRunInput,
  replacement: OwnershipReplacement,
): SystemBootstrapRunInput {
  if (replacement === "SDK") return { ...input, tearleads: {} as Tearleads };
  if (replacement === "container store") {
    return { ...input, containerContentsStore: {} as ContainerContentsStore };
  }
  return {
    ...input,
    appData: {
      ...input.appData,
      state: { ...input.appData.state, domainScope: createDomainScope() },
    },
  };
}

async function mountCompletedBootstrap(targetKey: string) {
  const f = controlledRuns();
  const original = bootstrapInput(targetKey);
  const view = renderController(f.runBootstrap, {
    bootstrapInput: original,
    enabled: true,
  });
  await waitFor(() => expect(f.runs).toHaveLength(1));
  await act(async () => f.runs[0]?.resolve("complete"));
  expect(view.result.current.status).toBe("ready");
  return {
    close: async () => {
      view.unmount();
      await f.close();
    },
    original,
    runs: f.runs,
    view,
  };
}

test.each(["SDK", "domain", "container store"] as const)(
  "completed bootstrap does not transfer to a replacement %s with the same target key",
  async (replacement) => {
    const mounted = await mountCompletedBootstrap("same-target");
    try {
      const next = replaceBootstrapOwnership(mounted.original, replacement);
      expect(next.targetKey).toBe(mounted.original.targetKey);
      await act(async () =>
        mounted.view.rerender({ bootstrapInput: next, enabled: true }),
      );
      expect(mounted.runs).toHaveLength(2);
      expect(mounted.runs[1]?.input).toBe(next);
      expect(mounted.view.result.current.status).toBe("running");
      await act(async () => mounted.runs[1]?.resolve("complete"));
      expect(mounted.view.result.current.status).toBe("ready");
    } finally {
      await mounted.close();
    }
  },
);

test("completed bootstrap survives incidental snapshots of the same owner", async () => {
  const mounted = await mountCompletedBootstrap("stable-target");
  try {
    const next = {
      ...mounted.original,
      appData: {
        ...mounted.original.appData,
        state: { ...mounted.original.appData.state, online: false },
      },
    };
    await act(async () =>
      mounted.view.rerender({ bootstrapInput: next, enabled: true }),
    );
    expect(mounted.runs).toHaveLength(1);
    expect(mounted.view.result.current.status).toBe("ready");
    expect(await mounted.view.result.current.ensureBootstrapped()).toEqual({
      completed: true,
    });
    expect(mounted.runs).toHaveLength(1);
  } finally {
    await mounted.close();
  }
});

test.each(["incomplete", "error"] as const)(
  "Strict Mode joins a single %s attempt without an unsolicited retry",
  async (outcome) => {
    const f = controlledRuns();
    const errors: unknown[] = [];
    const failure = new Error("bootstrap work failed");
    const view = renderController(
      f.runBootstrap,
      {
        bootstrapInput: bootstrapInput("stable-target"),
        enabled: true,
      },
      { strict: true, errors },
    );
    try {
      await waitFor(() => expect(f.runs).toHaveLength(1));
      await act(async () => {
        if (outcome === "error") f.runs[0]?.reject(failure);
        else f.runs[0]?.resolve("incomplete");
      });
      // Do not await an accidentally started second attempt: assert first,
      // then let close auto-resolve every test-owned attempt on failure.
      expect(f.runs).toHaveLength(1);
      expect(view.result.current.status).toBe(
        outcome === "error" ? "error" : "waiting",
      );
      expect(view.result.current.error).toBe(
        outcome === "error" ? failure : null,
      );
      expect(errors).toEqual(
        outcome === "error"
          ? [
              {
                message: "Failed to bootstrap system containers",
                cause: failure,
              },
            ]
          : [],
      );
    } finally {
      view.unmount();
      await f.close();
    }
  },
);

test.each(["unmount", "disable"] as const)(
  "a queued replacement cannot resume after %s or log the superseded rejection",
  async (expiration) => {
    const f = controlledRuns();
    const errors: unknown[] = [];
    const view = renderController(
      f.runBootstrap,
      {
        bootstrapInput: bootstrapInput("a"),
        enabled: true,
      },
      { errors },
    );
    try {
      await waitFor(() => expect(f.runs).toHaveLength(1));
      const oldFlight = view.result.current.ensureBootstrapped();
      await act(async () =>
        view.rerender({ bootstrapInput: bootstrapInput("b"), enabled: true }),
      );
      const queued = view.result.current.ensureBootstrapped();
      expect(f.runs).toHaveLength(1);
      await act(async () => {
        if (expiration === "unmount") view.unmount();
        else view.rerender({ bootstrapInput: null, enabled: false });
      });
      const failure = new Error("superseded work failed");
      await act(async () => {
        f.runs[0]?.reject(failure);
        await oldFlight;
      });
      expect(f.runs).toHaveLength(1);
      expect(errors).toEqual([]);
      if (expiration === "disable")
        expect(view.result.current.status).toBe("idle");
      expect(await queued).toEqual({ completed: false, skipped: true });
    } finally {
      view.unmount();
      await f.close();
    }
  },
);

test("busy SQLite refusals retry without entering error or logging diagnostics", async () => {
  jest.useFakeTimers();
  const errors: unknown[] = [];
  const observedStatuses: string[] = [];
  let attempts = 0;
  // Exceed one in-place retryWhileDatabaseBusy burst so the controller's own
  // timer-driven busy pause is exercised too.
  const failuresBeforeSuccess = DATABASE_BUSY_RUN_LIMIT + 1;
  let view: ReturnType<typeof renderController> | null = null;
  try {
    view = renderController(
      async () => {
        attempts += 1;
        if (attempts <= failuresBeforeSuccess) {
          throw new Error("Failed query", {
            cause: new Error(DATABASE_TRANSACTION_BUSY_MESSAGE),
          });
        }
        return "complete" as const;
      },
      { bootstrapInput: bootstrapInput("busy-target"), enabled: true },
      { errors },
    );
    observedStatuses.push(view.result.current.status);
    for (
      let step = 0;
      step < 30 && view.result.current.status !== "ready";
      step++
    ) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      observedStatuses.push(view.result.current.status);
    }
    expect(view.result.current.status).toBe("ready");
    expect(attempts).toBe(failuresBeforeSuccess + 1);
    expect(observedStatuses).not.toContain("error");
    expect(view.result.current.error).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    view?.unmount();
    jest.useRealTimers();
  }
});

test.each([
  [true, "waiting"],
  [false, "idle"],
] as const)(
  "the first render already knows that enabled is %p",
  (enabled, status) => {
    const rendered: string[] = [];
    renderHook(() => {
      const controller = useSystemBootstrapController({
        bootstrapInput: null,
        enabled,
        logError: () => undefined,
        runBootstrap: async () => "complete",
      });
      rendered.push(controller.status);
    });
    expect(new Set(rendered)).toEqual(new Set([status]));
  },
);
