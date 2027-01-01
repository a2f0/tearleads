/** JSON that throws when it is compared with a number or put into a text. */
export const UNCOMPARABLE = { toString: 1, valueOf: 1 };

/** Copies of `answer`, each with one value somewhere in it replaced by something else. */
export function brokenCopies(answer: unknown): unknown[] {
  if (typeof answer !== "object" || answer === null) return [];
  return Object.entries(answer).flatMap(([key, value]) =>
    [null, {}, UNCOMPARABLE, ...brokenCopies(value)].map((broken) =>
      Array.isArray(answer)
        ? answer.with(Number(key), broken)
        : { ...answer, [key]: broken },
    ),
  );
}
