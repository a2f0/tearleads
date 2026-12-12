/** Upper bounds, in ascending order, each with the label of values below it. */
export type CoarseBuckets = ReadonlyArray<readonly [number, string]>;

/** Elapsed-time buckets every coarse report shares, with `gte-30s` above. */
const ELAPSED_BUCKETS: CoarseBuckets = [
  [100, "lt-100ms"],
  [1_000, "lt-1s"],
  [3_000, "lt-3s"],
  [10_000, "lt-10s"],
  [30_000, "lt-30s"],
];
export const ELAPSED_LABELS: ReadonlyArray<string> = [
  ...ELAPSED_BUCKETS.map(([, label]) => label),
  "gte-30s",
];

/** The label of the first bucket `value` falls below, else `last`. */
export function bucketLabel(
  value: number,
  buckets: CoarseBuckets,
  last: string,
): string {
  return buckets.find(([limit]) => value < limit)?.[1] ?? last;
}

/** A coarse elapsed time: one of `ELAPSED_LABELS`. */
export function elapsedLabel(ms: number): string {
  return bucketLabel(ms, ELAPSED_BUCKETS, "gte-30s");
}

/** Fixed phrasings, each with the label it is reported as. */
export type Phrasings = ReadonlyArray<readonly [string, string]>;

/**
 * The label of the phrasing `message` starts with, else `other`. Nothing
 * after the prefix is kept.
 */
export function phrasingLabel(message: string, phrasings: Phrasings): string {
  const trimmed = message.trim();
  return (
    phrasings.find(([prefix]) => trimmed.startsWith(prefix))?.[1] ?? "other"
  );
}
