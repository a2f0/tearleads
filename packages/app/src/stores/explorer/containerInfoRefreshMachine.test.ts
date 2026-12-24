import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import {
  CONTAINER_INFO_COLLECT_MS,
  CONTAINER_INFO_MAX_RETRY_MS,
  CONTAINER_INFO_REST_MS,
  type ContainerInfoLoadOutcome,
  createContainerInfoRefresh,
} from "./containerInfoRefreshMachine";

const loaded = async (): Promise<ContainerInfoLoadOutcome> => "loaded";
const failed = async (): Promise<ContainerInfoLoadOutcome> => "failed";
const load = mock(loaded);
const reload = mock(() => void refresh.track(load));
let refresh: ReturnType<typeof createContainerInfoRefresh>;

beforeEach(() => {
  jest.useFakeTimers();
  load.mockReset();
  load.mockImplementation(loaded);
  reload.mockClear();
  refresh = createContainerInfoRefresh(reload);
});

afterEach(() => {
  refresh.stop();
  jest.useRealTimers();
});

/** Lets the time pass, and a load that has ended be noticed. */
async function pass(ms: number) {
  jest.advanceTimersByTime(ms);
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

/** A load that ends when the test says so. */
function holdLoad() {
  const held = Promise.withResolvers<ContainerInfoLoadOutcome>();
  load.mockImplementationOnce(() => held.promise);
  return (outcome: ContainerInfoLoadOutcome = "loaded") =>
    held.resolve(outcome);
}

test("changes that come close together cause one load", async () => {
  refresh.changed();
  await pass(CONTAINER_INFO_COLLECT_MS - 1);
  refresh.changed();
  refresh.changed();
  expect(load).toHaveBeenCalledTimes(0);
  await pass(1);
  expect(load).toHaveBeenCalledTimes(1);
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(load).toHaveBeenCalledTimes(1);
});

test("changes without an end cause one load per pause", async () => {
  // Another device imports 600 files, ten in a second.
  for (let file = 0; file < 600; file += 1) {
    refresh.changed();
    await pass(100);
  }
  expect(load).toHaveBeenCalledTimes(12);
  await pass(CONTAINER_INFO_REST_MS);
  expect(load).toHaveBeenCalledTimes(13);
});

test("a change during a load waits for it to end, and is not lost", async () => {
  const endLoad = holdLoad();
  void refresh.track(load);
  refresh.changed();
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(reload).toHaveBeenCalledTimes(0);
  endLoad();
  await pass(0);
  await pass(CONTAINER_INFO_REST_MS - 1);
  expect(reload).toHaveBeenCalledTimes(0);
  await pass(1);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a load for another reason brings the changes before it", async () => {
  refresh.changed();
  await pass(CONTAINER_INFO_COLLECT_MS - 1);
  void refresh.track(load);
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(reload).toHaveBeenCalledTimes(0);
  expect(load).toHaveBeenCalledTimes(1);
});

test("the end of a load that another has replaced does not count", async () => {
  const endFirst = holdLoad();
  const endSecond = holdLoad();
  void refresh.track(load);
  void refresh.track(load);
  refresh.changed();
  endFirst();
  await pass(0);
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(reload).toHaveBeenCalledTimes(0);
  endSecond();
  await pass(0);
  await pass(CONTAINER_INFO_REST_MS);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a load that throws has failed", async () => {
  load.mockImplementationOnce(() => Promise.reject(new Error("broken")));
  await expect(refresh.track(load)).rejects.toThrow("broken");
  await pass(CONTAINER_INFO_REST_MS);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a load that failed is tried again, less and less often", async () => {
  load.mockImplementation(failed);
  void refresh.track(load);
  await pass(0);
  let tries = 0;
  for (const seconds of [5, 10, 20, 40, 60, 60]) {
    await pass(seconds * 1_000 - 1);
    expect(reload).toHaveBeenCalledTimes(tries);
    await pass(1);
    tries += 1;
    expect(reload).toHaveBeenCalledTimes(tries);
  }

  // Once it has loaded, nothing is due, and the next failure starts over.
  load.mockImplementation(loaded);
  await pass(CONTAINER_INFO_MAX_RETRY_MS);
  await pass(CONTAINER_INFO_MAX_RETRY_MS * 10);
  expect(reload).toHaveBeenCalledTimes(tries + 1);
  load.mockImplementation(failed);
  refresh.changed();
  await pass(CONTAINER_INFO_COLLECT_MS);
  await pass(CONTAINER_INFO_REST_MS);
  expect(reload).toHaveBeenCalledTimes(tries + 3);
});

test("changes do not hurry a load that keeps failing", async () => {
  load.mockImplementation(failed);
  void refresh.track(load);
  await pass(0);
  for (let turn = 0; turn < 10; turn += 1) {
    refresh.changed();
    await pass(CONTAINER_INFO_REST_MS / 10);
  }
  expect(load).toHaveBeenCalledTimes(2);
});

test("a failed load that another has replaced is not tried again", async () => {
  const endFirst = holdLoad();
  void refresh.track(load);
  void refresh.track(load);
  await pass(0);
  endFirst("failed");
  await pass(CONTAINER_INFO_MAX_RETRY_MS);
  expect(reload).toHaveBeenCalledTimes(0);
});

test("nothing is loaded once it has stopped", async () => {
  refresh.changed();
  refresh.stop();
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(load).toHaveBeenCalledTimes(0);

  load.mockImplementation(failed);
  void refresh.track(load);
  await pass(0);
  refresh.stop();
  await pass(CONTAINER_INFO_MAX_RETRY_MS);
  expect(load).toHaveBeenCalledTimes(1);
});
