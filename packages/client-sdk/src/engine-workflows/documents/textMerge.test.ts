import { expect, test } from "bun:test";
import {
  type EngineDocumentTypedText,
  NO_TYPED_TEXT,
  resolveTypedText,
  transitionEngineDocumentTypedText,
} from "./engineDocumentTypedText";
import { mergeText, textDistance } from "./textMerge";

test.each([
  [
    "changes in two places",
    "one two three",
    "one 2 two three",
    "one two three four",
    "one 2 two three four",
  ],
  [
    "characters outside the basic plane",
    "a 😀 b",
    "a 😀 b!",
    "x a 😀 b",
    "x a 😀 b!",
  ],
  ["one side removed all of it", "abc", "", "abcd", "d"],
  ["both made the same change", "ab", "abc", "abc", "abc"],
  [
    "both added at one place",
    "List:",
    "List: mine",
    "List: theirs",
    "List: theirs mine",
  ],
])("merges %s", (_name, base, mine, theirs, merged) => {
  // Both additions start with a space, which is part of each.
  expect(mergeText(base, mine, theirs).replaceAll("  ", " ")).toBe(merged);
});

test("counts added and removed characters", () => {
  expect(textDistance("kitten", "sitting")).toBe(5);
  expect(textDistance("", "abc")).toBe(3);
});

test("text in which nearly everything changed keeps what either side added", () => {
  const merged = mergeText(
    "a".repeat(3_000),
    "b".repeat(3_000),
    "c".repeat(3_000),
  );
  expect(merged).toBe("c".repeat(3_000) + "b".repeat(3_000));
});

/** A reproducible source of small random numbers. */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    return state % below;
  };
}

test("typing appears once whether or not the engine stored it before it stopped", () => {
  const next = randomNumbers(11);
  const word = (length: number, letters: string) =>
    Array.from(
      { length: next(length) },
      () => letters[next(letters.length)],
    ).join("");
  const changed = (text: string, letters: string) => {
    const at = next(text.length + 1);
    return text.slice(0, at) + word(6, letters) + text.slice(at + next(3));
  };
  const only = (text: string, letters: string) =>
    Array.from(text)
      .filter((letter) => letters.includes(letter))
      .join("");
  for (let run = 0; run < 3_000; run += 1) {
    const before = word(40, "abcdef ");
    const typed = changed(before, "MNO");
    const later = next(2) === 0 ? typed : `${typed}PQ`;
    let state: EngineDocumentTypedText = NO_TYPED_TEXT;
    for (const event of [
      { engineText: before, text: typed, type: "typed" },
      { engineText: typed, text: typed, type: "sent", version: "v1" },
      { engineText: before, text: later, type: "typed" },
    ] as const) {
      state = transitionEngineDocumentTypedText(state, event);
    }
    if (state.status === "none") throw new Error("typed text was dropped");
    const stored = next(2) === 0 ? typed : before;
    expect(resolveTypedText(state, stored)).toBe(later);
    const elsewhere = `${word(5, "xyz")}${stored}`;
    const merged = resolveTypedText(state, elsewhere);
    expect(only(merged, "MNOPQ")).toBe(only(later, "MNOPQ"));
    expect(only(merged, "xyz")).toBe(only(elsewhere, "xyz"));
  }
});

test("a write that fails again and again keeps the first version and the newest ones", () => {
  let state = transitionEngineDocumentTypedText(NO_TYPED_TEXT, {
    engineText: "",
    text: "0",
    type: "typed",
  });
  for (let count = 1; count <= 100; count += 1) {
    const text = String(count);
    const sent = {
      engineText: text,
      text,
      type: "sent",
      version: "v1",
    } as const;
    state = transitionEngineDocumentTypedText(state, sent);
  }
  if (state.status === "none") throw new Error("typed text was dropped");
  expect(state.versions.length).toBeLessThan(20);
  expect(state.versions[0]?.engineText).toBe("");
  expect(state.versions.at(-1)?.engineText).toBe("100");
});
