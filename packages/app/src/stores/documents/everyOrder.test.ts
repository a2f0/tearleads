import { expect, test } from "bun:test";
import { inEveryOrder } from "../../../test/helpers/everyOrder";

test("every way to choose is taken once, also where a choice opens others", async () => {
  const seen: string[] = [];
  const runs = await inEveryOrder(async (choose) => {
    const first = choose(3);
    seen.push(first === 1 ? `1${choose(2)}${choose(2)}` : String(first));
  });
  expect(seen).toEqual(["0", "100", "101", "110", "111", "2"]);
  expect(runs).toBe(6);
});
