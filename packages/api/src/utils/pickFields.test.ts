import { expect, test } from "bun:test";
import { pickFields } from "./pickFields";

test("keeps only the named fields, in the order they are named", () => {
  const picked = pickFields({ extra: true, second: null, first: 1 }, [
    "first",
    "second",
  ]);
  expect(JSON.stringify(picked)).toBe('{"first":1,"second":null}');
});
