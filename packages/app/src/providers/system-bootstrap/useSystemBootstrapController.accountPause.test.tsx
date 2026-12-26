import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import {
  bootstrapInput,
  controlledRuns,
  renderController,
} from "./systemBootstrapController.testFixtures";

// A signed-in run that could not learn what the account holds leaves the
// machine in awaiting-account. Entering that state starts a pause, and the
// pause ending is what asks again: the tree does not change when a listing
// fails, so nothing else would.

type Mounted = Pick<ReturnType<typeof mount>, "runs" | "view">;
let mounted: Mounted | null = null;

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(async () => {
  mounted?.view.unmount();
  await mounted?.runs.close();
  mounted = null;
  cleanup();
  jest.useRealTimers();
});

const pass = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

const flush = () => pass(0);

/** A controller for `input` whose runs the test settles one by one. */
function mount(
  input = bootstrapInput("account"),
  options: {
    readonly accountPauseMs?: (unansweredRuns: number) => number;
    readonly accountReachable?: boolean;
  } = {},
) {
  const runs = controlledRuns();
  const { accountPauseMs = () => 20, accountReachable } = options;
  const view = renderController(
    runs.runBootstrap,
    {
      ...(accountReachable === undefined ? {} : { accountReachable }),
      bootstrapInput: input,
      enabled: true,
    },
    { accountPauseMs },
  );
  const settle = async (
    run: number,
    outcome: Parameters<(typeof runs.runs)[number]["resolve"]>[0],
  ) => {
    await flush();
    expect(runs.runs).toHaveLength(run + 1);
    await act(async () => {
      runs.runs[run]?.resolve(outcome);
      await jest.advanceTimersByTimeAsync(0);
    });
  };
  mounted = { runs, view };
  return { runs, settle, status: () => view.result.current.status, view };
}

test("a run the account could not answer pauses, then asks again with the same input", async () => {
  const input = bootstrapInput("account");
  const controller = mount(input);

  await controller.settle(0, "account-unknown");
  expect(controller.status()).toBe("awaiting-account");
  // Nothing gates on a pause: the device works without the account.
  expect(controller.view.result.current.isBootstrapping).toBe(false);
  expect(controller.view.result.current.error).toBeNull();

  // Nothing changed but the time: the pause alone starts the next run.
  await pass(19);
  expect(controller.runs.runs).toHaveLength(1);
  await pass(1);
  expect(controller.runs.runs).toHaveLength(2);
  expect(controller.runs.runs[1]?.input).toBe(input);
  expect(controller.status()).toBe("running");
  await controller.settle(1, "complete");
  expect(controller.status()).toBe("ready");
});

test("the pause grows with each unanswered run and starts over once the account answers", async () => {
  const unanswered: number[] = [];
  const controller = mount(undefined, {
    accountPauseMs: (runs) => {
      unanswered.push(runs);
      return 10;
    },
  });

  for (const run of [0, 1, 2]) {
    await controller.settle(run, "account-unknown");
    await pass(10);
  }
  expect(unanswered).toEqual([1, 2, 3]);

  // The account answered, though the device is not done: the count is of
  // consecutive unanswered runs.
  await controller.settle(3, "incomplete");
  expect(controller.status()).toBe("waiting");
  await act(async () =>
    controller.view.rerender({
      bootstrapInput: bootstrapInput("next"),
      enabled: true,
    }),
  );
  await controller.settle(4, "account-unknown");
  // A pause is sized only for a run the account could not answer.
  expect(unanswered).toEqual([1, 2, 3, 1]);
});

test("an account that cannot be reached is not asked again until it can be", async () => {
  const input = bootstrapInput("account");
  const controller = mount(input, {
    accountPauseMs: () => 10,
    accountReachable: false,
  });

  await controller.settle(0, "account-unknown");
  await pass(60);
  expect(controller.runs.runs).toHaveLength(1);
  expect(controller.status()).toBe("awaiting-account");

  await act(async () =>
    controller.view.rerender({
      accountReachable: true,
      bootstrapInput: input,
      enabled: true,
    }),
  );
  await flush();
  expect(controller.runs.runs).toHaveLength(2);
});

test("a newer input ends the pause, and the pause it replaced starts nothing", async () => {
  const controller = mount(undefined, { accountPauseMs: () => 40 });

  await controller.settle(0, "account-unknown");
  const next = bootstrapInput("next");
  await act(async () =>
    controller.view.rerender({ bootstrapInput: next, enabled: true }),
  );
  await flush();
  expect(controller.runs.runs).toHaveLength(2);
  expect(controller.runs.runs[1]?.input).toBe(next);
  await controller.settle(1, "complete");
  expect(controller.status()).toBe("ready");

  await pass(120);
  expect(controller.runs.runs).toHaveLength(2);
  expect(controller.status()).toBe("ready");
});

test("a rebuilt input for the same target does not cut the pause short", async () => {
  // The provider rebuilds its input on every runtime publication.
  const input = bootstrapInput("account");
  const controller = mount(input, { accountPauseMs: () => 150 });

  await controller.settle(0, "account-unknown");
  for (let publication = 0; publication < 3; publication += 1) {
    await act(async () =>
      controller.view.rerender({
        bootstrapInput: { ...input, appData: { ...input.appData } },
        enabled: true,
      }),
    );
  }
  await pass(40);
  expect(controller.runs.runs).toHaveLength(1);
  expect(controller.status()).toBe("awaiting-account");

  // The pause itself still asks, for the input that is current by then.
  await pass(110);
  expect(controller.runs.runs).toHaveLength(2);
});

test("a rebuilt input that is signed out runs at once: it asks nobody", async () => {
  const input = bootstrapInput("account");
  const controller = mount(input, { accountPauseMs: () => 10_000 });

  await controller.settle(0, "account-unknown");
  const signedOut = {
    ...input,
    appData: {
      ...input.appData,
      auth: { ...input.appData.auth, isAuthenticated: false },
    },
  };
  await act(async () =>
    controller.view.rerender({ bootstrapInput: signedOut, enabled: true }),
  );
  await flush();
  expect(controller.runs.runs).toHaveLength(2);
  expect(controller.runs.runs[1]?.input).toBe(signedOut);
});

test("an account that can be reached again is asked at once, and its pauses start over", async () => {
  const unanswered: number[] = [];
  const input = bootstrapInput("account");
  const controller = mount(input, {
    accountPauseMs: (runs) => {
      unanswered.push(runs);
      return runs === 1 ? 20 : 10_000;
    },
  });
  const reach = (accountReachable: boolean) =>
    act(async () =>
      controller.view.rerender({
        accountReachable,
        bootstrapInput: input,
        enabled: true,
      }),
    );

  await controller.settle(0, "account-unknown");
  await pass(20);
  await controller.settle(1, "account-unknown");
  // The second pause is a long one, and the device goes offline in it.
  expect(unanswered.at(-1)).toBe(2);
  await reach(false);
  await reach(true);
  await flush();
  expect(controller.runs.runs).toHaveLength(3);

  await controller.settle(2, "account-unknown");
  expect(unanswered.at(-1)).toBe(1);
});
