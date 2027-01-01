/** Copies of `answer`, each with one value somewhere in it replaced by null or an empty object. */
export function brokenCopies(answer: unknown): unknown[] {
  if (typeof answer !== "object" || answer === null) return [];
  return Object.entries(answer).flatMap(([key, value]) =>
    [null, {}, ...brokenCopies(value)].map((broken) =>
      Array.isArray(answer)
        ? answer.with(Number(key), broken)
        : { ...answer, [key]: broken },
    ),
  );
}
