import { expect, test } from "bun:test";
import {
  compareOrderKeys,
  isValidOrderKey,
  orderKeyBetween,
  planOrderPlacement,
} from "./todoOrder";

test("a key sits strictly between its bounds and never ends in zero", () => {
  const cases: Array<[string | null, string | null]> = [
    [null, null],
    [null, "V"],
    ["V", null],
    ["V", "W"],
    ["V", "V1"],
    ["a", "a01"],
    ["z", null],
    ["zz", null],
    [null, "01"],
    ["1", "2"],
  ];
  for (const [lower, upper] of cases) {
    const key = orderKeyBetween(lower, upper);
    expect(isValidOrderKey(key)).toBe(true);
    if (lower !== null) expect(key > lower).toBe(true);
    if (upper !== null) expect(key < upper).toBe(true);
  }
});

test("bounds that are not strictly ordered are refused", () => {
  expect(() => orderKeyBetween("V", "V")).toThrow();
  expect(() => orderKeyBetween("W", "V")).toThrow();
});

test("appending keeps keys short", () => {
  let last: string | null = null;
  for (let index = 0; index < 300; index += 1) {
    const next = orderKeyBetween(last, null);
    if (last !== null) expect(next > last).toBe(true);
    last = next;
  }
  expect(last?.length ?? 0).toBeLessThanOrEqual(12);
});

test("repeated inserts at the front and between neighbours stay ordered", () => {
  const keys = [orderKeyBetween(null, null)];
  for (let index = 0; index < 50; index += 1) {
    keys.unshift(orderKeyBetween(null, keys[0] ?? null));
    keys.splice(2, 0, orderKeyBetween(keys[1] ?? null, keys[2] ?? null));
  }
  const sorted = [...keys].sort(compareOrderKeys);
  expect(sorted).toEqual(keys);
  expect(new Set(keys).size).toBe(keys.length);
});

test("invalid stored keys sort first, as unset keys do", () => {
  expect(compareOrderKeys("V0", "1")).toBe(-1);
  expect(compareOrderKeys("", "1")).toBe(-1);
  expect(compareOrderKeys("bad key", "")).toBe(0);
});

test("placement writes one key between strictly ordered neighbours", () => {
  const siblings = [
    { id: "a", order: "G" },
    { id: "b", order: "V" },
  ];
  const writes = planOrderPlacement(siblings, 1, "moving");
  expect(writes).toHaveLength(1);
  const [write] = writes;
  expect(write?.id).toBe("moving");
  expect((write?.order ?? "") > "G" && (write?.order ?? "") < "V").toBe(true);
});

test("placement after a tied key rekeys the tied run in its order", () => {
  // Two peers appended at once and both chose "V".
  const siblings = [
    { id: "a", order: "G" },
    { id: "b", order: "V" },
    { id: "c", order: "V" },
    { id: "d", order: "k" },
  ];
  const writes = planOrderPlacement(siblings, 2, "moving");
  expect(writes.map((write) => write.id)).toEqual(["moving", "c"]);
  const keys = writes.map((write) => write.order);
  expect(keys[0] && keys[0] > "V").toBe(true);
  expect(keys[1] && keys[0] && keys[1] > keys[0] && keys[1] < "k").toBe(true);
});

test("placement at the front rekeys items whose keys were never set", () => {
  const siblings = [
    { id: "a", order: "" },
    { id: "b", order: "" },
    { id: "c", order: "V" },
  ];
  const writes = planOrderPlacement(siblings, 0, "moving");
  expect(writes.map((write) => write.id)).toEqual(["moving", "a", "b"]);
  const keys = writes.map((write) => write.order);
  expect([...keys].sort(compareOrderKeys)).toEqual(keys);
  expect((keys.at(-1) ?? "") < "V").toBe(true);
});
