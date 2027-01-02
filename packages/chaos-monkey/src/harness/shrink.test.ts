import { expect, test } from "bun:test";
import { failureKind, headline, shrink } from "./shrink";

/** Shrinks 1 to `count` under `fails`, and counts how often it was asked. */
async function shrinkNumbers(
  count: number,
  fails: (candidate: readonly number[]) => boolean,
) {
  const asked: string[] = [];
  const all = Array.from({ length: count }, (_, index) => index + 1);
  const kept = await shrink(all, async (candidate) => {
    asked.push(candidate.join());
    return fails(candidate);
  });
  return { asked, kept };
}

test.each([
  ["one item", [7]],
  ["two items far apart", [2, 23]],
  ["three items", [1, 12, 24]],
  ["nothing at all", []],
])("keeps only %s that the failure needs", async (_, needed) => {
  const { kept } = await shrinkNumbers(24, (candidate) =>
    needed.every((item) => candidate.includes(item)),
  );
  expect(kept).toEqual(needed);
});

test("tries again what could not go before something else went", async () => {
  // 1 can go only once 2 is gone.
  const { kept } = await shrinkNumbers(
    3,
    (candidate) =>
      candidate.includes(3) &&
      (candidate.includes(1) || !candidate.includes(2)),
  );
  expect(kept).toEqual([3]);
});

test("keeps the whole list when every part matters", async () => {
  const { asked, kept } = await shrinkNumbers(
    4,
    (candidate) => candidate.length === 4,
  );
  expect(kept).toEqual([1, 2, 3, 4]);
  expect(asked).not.toContain("1,2,3,4");
});

test("a headline leaves the log out and keeps quoted text whole", () => {
  expect(
    headline('\nbob: shows "a (b" instead of "c" (logged: HTTP 403)\nx'),
  ).toBe('bob: shows "a (b" instead of "c"');
  expect(headline("could not create it")).toBe("could not create it");
});

test("two failed assertions are two kinds, also once shortened", () => {
  const message = (difference: object) => {
    try {
      expect({ device: "bob", leaked: false, lost: 0, ...difference }).toEqual({
        device: "bob",
        leaked: false,
        lost: 0,
      });
    } catch (error) {
      if (error instanceof Error) return error.message;
    }
    throw new Error("The assertion passed");
  };
  const leak = message({ leaked: true });
  expect(failureKind(leak)).toEndWith("toEqual(expected) leaked");
  expect(failureKind(message({ lost: 1 }))).not.toBe(failureKind(leak));
  expect(failureKind(headline(leak))).toBe(failureKind(leak));
  const red = (text: string) => `\u001b[31m${text}\u001b[0m`;
  const colored = Bun.stripANSI(leak).split("\n").map(red).join("\n");
  expect(failureKind(colored)).toBe(failureKind(leak));
});

test("the same failure is one kind on any device and with any text", () => {
  const kind = failureKind('bob: shows "a\\n\\"b" instead of "c" after 31 ms');
  expect(kind).toBe("DEVICE: shows TEXT instead of TEXT after N ms");
  expect(
    failureKind('\ncarol-device-2: shows "" instead of "d" after 7 ms'),
  ).toBe(kind);
  expect(
    failureKind('bob: shows "(" instead of "c" after 5 ms (logged: HTTP 403)'),
  ).toBe(kind);
  expect(failureKind("bob could not create Folder-3")).not.toBe(kind);
});
