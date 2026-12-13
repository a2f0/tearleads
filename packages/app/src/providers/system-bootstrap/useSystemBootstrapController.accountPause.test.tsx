import { afterEach, expect, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  bootstrapInput,
  controlledRuns,
  renderController,
} from "./systemBootstrapController.testFixtures";

afterEach(() => cleanup());

// A signed-in run that could not learn what the account holds leaves the
// machine in awaiting-account. Entering that state starts a pause, and the
// pause ending is what asks again: the tree does not change when a listing
// fails, so nothing else would.
test("a run the account could not answer pauses, then asks again with the same input", async () => {
  const f = controlledRuns();
  const input = bootstrapInput("account");
  const view = renderController(
    f.runBootstrap,
    { bootstrapInput: input, enabled: true },
    { accountPauseMs: () => 20 },
  );
  try {
    await waitFor(() => expect(f.runs).toHaveLength(1));
    await act(async () => f.runs[0]?.resolve("account-unknown"));
    expect(view.result.current.status).toBe("awaiting-account");
    // Nothing gates on a pause: the device works without the account.
    expect(view.result.current.isBootstrapping).toBe(false);
    expect(view.result.current.error).toBeNull();

    // Nothing changed but the time: the pause alone starts the next run.
    await waitFor(() => expect(f.runs).toHaveLength(2));
    expect(f.runs[1]?.input).toBe(input);
    expect(view.result.current.status).toBe("running");
    await act(async () => f.runs[1]?.resolve("complete"));
    expect(view.result.current.status).toBe("ready");
  } finally {
    view.unmount();
    await f.close();
  }
});

test("the pause grows with each unanswered run and starts over once the account answers", async () => {
  const f = controlledRuns();
  const unanswered: number[] = [];
  const view = renderController(
    f.runBootstrap,
    { bootstrapInput: bootstrapInput("account"), enabled: true },
    {
      accountPauseMs: (runs) => {
        unanswered.push(runs);
        return 10;
      },
    },
  );
  try {
    for (const run of [0, 1, 2]) {
      await waitFor(() => expect(f.runs).toHaveLength(run + 1));
      await act(async () => f.runs[run]?.resolve("account-unknown"));
    }
    expect(unanswered).toEqual([1, 2, 3]);

    // The account answered, though the device is not done: the count is of
    // consecutive unanswered runs.
    await waitFor(() => expect(f.runs).toHaveLength(4));
    await act(async () => f.runs[3]?.resolve("incomplete"));
    expect(view.result.current.status).toBe("waiting");
    await act(async () =>
      view.rerender({ bootstrapInput: bootstrapInput("next"), enabled: true }),
    );
    await waitFor(() => expect(f.runs).toHaveLength(5));
    await act(async () => f.runs[4]?.resolve("account-unknown"));
    expect(unanswered.at(-1)).toBe(1);
  } finally {
    view.unmount();
    await f.close();
  }
});

test("an account that cannot be reached is not asked again until it can be", async () => {
  const f = controlledRuns();
  const input = bootstrapInput("account");
  const view = renderController(
    f.runBootstrap,
    { accountReachable: false, bootstrapInput: input, enabled: true },
    { accountPauseMs: () => 10 },
  );
  try {
    await waitFor(() => expect(f.runs).toHaveLength(1));
    await act(async () => f.runs[0]?.resolve("account-unknown"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(f.runs).toHaveLength(1);
    expect(view.result.current.status).toBe("awaiting-account");

    await act(async () =>
      view.rerender({
        accountReachable: true,
        bootstrapInput: input,
        enabled: true,
      }),
    );
    await waitFor(() => expect(f.runs).toHaveLength(2));
  } finally {
    view.unmount();
    await f.close();
  }
});

test("a newer input ends the pause, and the pause it replaced starts nothing", async () => {
  const f = controlledRuns();
  const view = renderController(
    f.runBootstrap,
    { bootstrapInput: bootstrapInput("account"), enabled: true },
    { accountPauseMs: () => 40 },
  );
  try {
    await waitFor(() => expect(f.runs).toHaveLength(1));
    await act(async () => f.runs[0]?.resolve("account-unknown"));
    const next = bootstrapInput("next");
    await act(async () =>
      view.rerender({ bootstrapInput: next, enabled: true }),
    );
    await waitFor(() => expect(f.runs).toHaveLength(2));
    expect(f.runs[1]?.input).toBe(next);
    await act(async () => f.runs[1]?.resolve("complete"));
    expect(view.result.current.status).toBe("ready");

    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    expect(f.runs).toHaveLength(2);
    expect(view.result.current.status).toBe("ready");
  } finally {
    view.unmount();
    await f.close();
  }
});
