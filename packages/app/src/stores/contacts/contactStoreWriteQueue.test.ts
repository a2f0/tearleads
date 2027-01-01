import { expect, test } from "bun:test";
import { EngineClosedError } from "@tearleads/client-sdk/engine-workflows";
import type { ContactsStoreState } from "./contactStoreTypes";
import {
  queueBackgroundContactWrite,
  queueContactWrite,
} from "./contactStoreWriteQueue";

const CLOSED = new EngineClosedError("EngineClient is closed.");
const REFUSED = new Error("The database refused it.");

function createQueue() {
  const logged: unknown[] = [];
  const state = {
    dependencies: {
      logError: (_message: string, error: unknown) => void logged.push(error),
    },
    writeChain: Promise.resolve(),
  } as unknown as ContactsStoreState;
  return { logged, state };
}

const failWith = (error: Error) => async (): Promise<boolean> => {
  throw error;
};

test("an edit that finds its engine closed is logged, since it is lost", async () => {
  const { logged, state } = createQueue();
  expect(
    await queueContactWrite(state, "Edit failed.", failWith(CLOSED)),
  ).toBeUndefined();
  expect(logged).toEqual([CLOSED]);
});

test("a background write logs every failure but a closed engine", async () => {
  const { logged, state } = createQueue();
  const write = (work: () => Promise<boolean>) =>
    queueBackgroundContactWrite(state, "Write failed.", work);
  expect(await write(failWith(CLOSED))).toBe(false);
  expect(logged).toEqual([]);
  expect(await write(failWith(REFUSED))).toBeUndefined();
  expect(logged).toEqual([REFUSED]);
  expect(await write(async () => true)).toBe(true);
});
