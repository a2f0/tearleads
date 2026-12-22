import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { createGroupNameRetry } from "./groupNameRetryMachine";

const START = 1_800_000_000_000;
const HOUR_MS = 3_600_000;

/** A read that was due. It misses nothing, unless the test says so afterwards. */
const read = mock(() => retry.send({ retry: true, type: "read-started" }));
let retry: ReturnType<typeof createGroupNameRetry>;

beforeEach(() => {
  jest.useFakeTimers({ now: START });
  read.mockClear();
  retry = createGroupNameRetry(read);
});

afterEach(() => {
  retry.stop();
  jest.useRealTimers();
  Reflect.deleteProperty(document, "hidden");
});

const finishSync = () => retry.send({ type: "sync-finished" });

function missNames(pauseMs: number) {
  retry.send({ retryAt: Date.now() + pauseMs, type: "names-missed" });
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

test("syncs during the pause allow one read, and only after the pause", () => {
  missNames(10_000);
  jest.advanceTimersByTime(3_000);
  finishSync();
  finishSync();
  jest.advanceTimersByTime(2_000);
  finishSync();
  jest.advanceTimersByTime(4_999);
  expect(read).toHaveBeenCalledTimes(0);
  jest.advanceTimersByTime(1);
  expect(read).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(HOUR_MS);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a sync that ends after the pause allows a read at once", () => {
  missNames(10_000);
  jest.advanceTimersByTime(10_000);
  expect(read).toHaveBeenCalledTimes(0);
  finishSync();
  expect(read).toHaveBeenCalledTimes(1);
});

test("a sync that ends while the names are read counts as well", () => {
  retry.send({ retry: false, type: "read-started" });
  finishSync();
  missNames(10_000);
  jest.advanceTimersByTime(10_000);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a read for another reason does not use up the sync", () => {
  missNames(10_000);
  jest.advanceTimersByTime(4_000);
  finishSync();
  // The sync also changed the organization, so the page reads that. It is too early.
  retry.send({ retry: false, type: "read-started" });
  missNames(6_000);
  jest.advanceTimersByTime(6_000);
  expect(read).toHaveBeenCalledTimes(1);

  // The read that was due used the sync up, so the next one needs a sync of its own.
  missNames(20_000);
  jest.advanceTimersByTime(HOUR_MS);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a hidden page reads once it is shown, but not before the pause is over", () => {
  missNames(10_000);
  setHidden(true);
  finishSync();
  jest.advanceTimersByTime(HOUR_MS);
  expect(read).toHaveBeenCalledTimes(0);
  setHidden(false);
  expect(read).toHaveBeenCalledTimes(1);

  missNames(20_000);
  setHidden(true);
  finishSync();
  jest.advanceTimersByTime(5_000);
  setHidden(false);
  jest.advanceTimersByTime(14_999);
  expect(read).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(1);
  expect(read).toHaveBeenCalledTimes(2);
});

test("what is due waits until nothing holds it back", () => {
  let paused = true;
  retry.stop();
  retry = createGroupNameRetry(read, () => paused);
  missNames(10_000);
  finishSync();
  jest.advanceTimersByTime(HOUR_MS);
  retry.resume();
  expect(read).toHaveBeenCalledTimes(0);
  paused = false;
  retry.resume();
  expect(read).toHaveBeenCalledTimes(1);

  // The end of a pause is no sync, and does not shorten the wait.
  missNames(20_000);
  jest.advanceTimersByTime(HOUR_MS);
  retry.resume();
  expect(read).toHaveBeenCalledTimes(1);
  missNames(20_000);
  finishSync();
  retry.resume();
  expect(read).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(20_000);
  expect(read).toHaveBeenCalledTimes(2);
});

test("without a finished sync nothing is read, however long it takes", () => {
  missNames(10_000);
  jest.advanceTimersByTime(HOUR_MS);
  setHidden(true);
  setHidden(false);
  expect(read).toHaveBeenCalledTimes(0);
});

test("nothing is read after the end, or when no name can come any more", () => {
  missNames(10_000);
  finishSync();
  jest.advanceTimersByTime(10_000);
  expect(read).toHaveBeenCalledTimes(1);
  // All names are there, or refused for good: the read reports nothing as missed.
  finishSync();
  jest.advanceTimersByTime(HOUR_MS);
  expect(read).toHaveBeenCalledTimes(1);

  missNames(10_000);
  finishSync();
  retry.stop();
  for (const event of [
    { retryAt: Date.now(), type: "names-missed" },
    { type: "sync-finished" },
    { retryAt: Date.now() + 1_000, type: "names-missed" },
  ] as const) {
    retry.send(event);
  }
  jest.advanceTimersByTime(HOUR_MS);
  setHidden(false);
  expect(read).toHaveBeenCalledTimes(1);
});
