import { expect, test } from "bun:test";
import { sameFields, sameItems } from "./equality";

interface Entry {
  id: string;
  note?: string | undefined;
  tags: ReadonlyArray<string>;
}

const sameEntry = sameFields<Entry>({
  id: "identical",
  note: "identical",
  tags: (left, right) => sameItems(left, right),
});

const ENTRY: Entry = { id: "1", note: "first", tags: ["a", "b"] };

test("sameFields compares every field it names, each its own way", () => {
  expect(sameEntry(ENTRY, { ...ENTRY, tags: ["a", "b"] })).toBe(true);
  expect(sameEntry(ENTRY, { ...ENTRY, id: "2" })).toBe(false);
  expect(sameEntry(ENTRY, { ...ENTRY, note: "second" })).toBe(false);
  expect(sameEntry(ENTRY, { ...ENTRY, tags: ["b", "a"] })).toBe(false);
  // A field left out holds what one set to undefined does.
  expect(
    sameEntry({ id: "1", tags: [] }, { id: "1", note: undefined, tags: [] }),
  ).toBe(true);
  expect(sameEntry(ENTRY, { id: "1", tags: ENTRY.tags })).toBe(false);
});

test("sameItems compares lists in order, by identity unless told otherwise", () => {
  expect(sameItems(["a", "b"], ["a", "b"])).toBe(true);
  expect(sameItems(["a", "b"], ["b", "a"])).toBe(false);
  expect(sameItems(["a", "b"], ["a"])).toBe(false);
  expect(sameItems(["a"], ["a", "b"])).toBe(false);
  expect(sameItems([ENTRY], [{ ...ENTRY }])).toBe(false);
  expect(sameItems([ENTRY], [{ ...ENTRY }], sameEntry)).toBe(true);
  expect(sameItems([ENTRY], [{ ...ENTRY, id: "2" }], sameEntry)).toBe(false);
});

test("sameItems tells a missing list from an empty one", () => {
  expect(sameItems(undefined, undefined)).toBe(true);
  expect(sameItems(null, null)).toBe(true);
  expect(sameItems([], [])).toBe(true);
  expect(sameItems<string>(undefined, [])).toBe(false);
  expect(sameItems<string>([], null)).toBe(false);
  expect(sameItems<string>(null, undefined)).toBe(false);
});
