import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import {
  CONTAINER_INFO_COLLECT_MS,
  CONTAINER_INFO_REST_MS,
  createContainerInfoRefresh,
} from "./containerInfoRefreshMachine";

const load = mock(() => Promise.resolve());
const reload = mock(() => void refresh.track(load));
let refresh: ReturnType<typeof createContainerInfoRefresh>;

beforeEach(() => {
  jest.useFakeTimers();
  load.mockReset();
  load.mockImplementation(() => Promise.resolve());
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
  const held = Promise.withResolvers<void>();
  load.mockImplementationOnce(() => held.promise);
  return held.resolve;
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

test("a load that fails ends as well", async () => {
  load.mockImplementationOnce(() => Promise.reject(new Error("offline")));
  await expect(refresh.track(load)).rejects.toThrow("offline");
  refresh.changed();
  await pass(CONTAINER_INFO_REST_MS);
  expect(reload).toHaveBeenCalledTimes(1);
});

test("nothing is loaded once it has stopped", async () => {
  refresh.changed();
  refresh.stop();
  await pass(CONTAINER_INFO_REST_MS * 10);
  expect(load).toHaveBeenCalledTimes(0);
});
