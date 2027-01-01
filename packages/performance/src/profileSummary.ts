export interface Range {
  readonly min: number;
  readonly max: number;
}

export interface TestCounts {
  readonly pass: number;
  readonly fail: number;
}

/** `unprofiled`: the file passed but emitted no profile records. */
export type ProfileRunStatus = "passed" | "failed" | "timed-out" | "unprofiled";

export type ProfileReportStatus = "running" | "complete" | "failed";

export type RunCaptureState<TSummary> =
  | { readonly status: "off" }
  | { readonly status: "missing"; readonly capture: string }
  | {
      readonly status: "captured";
      readonly capture: string;
      readonly summary: TSummary;
    };

export interface ProfileRuntime {
  readonly bun: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpu: string | null;
}

export interface ProfileCaptureFlagOptions {
  /** Capture the API's statements beside the request profile. */
  readonly statements: boolean;
  /** Hash each statement's bind values to split pure read repeats. */
  readonly paramHash: boolean;
  /** Record local client SQLite statements and mutation-lock holds. */
  readonly clientStatements: boolean;
  /** Record sanitized per-pane/device field bytes, echoes, redeliveries, and head re-reads. */
  readonly payloadAudit: boolean;
  /** Capture filtered issuer call stacks beside `--payload-audit`. */
  readonly stacks: boolean;
}

export type ProfileOptionsFor<TFilterKey extends string> =
  | ({
      readonly mode: "run";
      readonly samples: number;
      readonly baseline: string | null;
    } & Readonly<Record<TFilterKey, readonly string[]>> &
      ProfileCaptureFlagOptions)
  | {
      readonly mode: "compare";
      readonly before: string;
      readonly after: string;
    };

export interface ProfileHostBase<TItem> {
  readonly discover: () => Promise<TItem[]>;
  readonly reportDirectory: string;
  readonly print: (text: string) => void;
}

export interface ProfileRunBase {
  /** Path relative to the target package (`packages/app` or `packages/bob-and-alice`). */
  readonly file: string;
  /** 1-based sample number. */
  readonly sample: number;
  readonly status: ProfileRunStatus;
  readonly exitCode: number | null;
  readonly wallMs: number;
  readonly tests: TestCounts | null;
  /** The run's complete output, private beside the report. */
  readonly log: string;
}

export interface ProfileReportBase<
  TScenario extends string,
  TOptions,
  TSummary,
  TRun,
> {
  readonly scenario: TScenario;
  readonly runId: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly status: ProfileReportStatus;
  readonly revision: string;
  readonly dirty: boolean;
  readonly runtime: ProfileRuntime;
  readonly options: TOptions;
  readonly boundary: string;
  readonly summary: readonly TSummary[];
  readonly runs: readonly TRun[];
}

export function valueRange(values: readonly number[]): Range {
  return { min: Math.min(...values), max: Math.max(...values) };
}

export function capturedRange(
  counts: readonly (number | undefined)[],
): Range | null {
  const captured = counts.filter((count) => count !== undefined);
  return captured.length === counts.length && captured.length > 0
    ? valueRange(captured)
    : null;
}

export function sortedKeys(keys: Iterable<string>): string[] {
  return [...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function sameRange(a: Range, b: Range): boolean {
  return a.min === b.min && a.max === b.max;
}

/** True when presence, nested entries, or any compared range differs. */
export function summaryPairChanged<T>(
  change: { readonly before: T | null; readonly after: T | null },
  hasChildChanges: boolean,
  required: (before: T, after: T) => readonly (readonly [Range, Range])[],
  optional?: (
    before: T,
    after: T,
  ) => readonly (readonly [Range | null, Range | null])[],
): boolean {
  const { before, after } = change;
  if (!before || !after) return true;
  if (hasChildChanges) return true;
  return (
    required(before, after).some(([prev, next]) => !sameRange(prev, next)) ||
    (optional?.(before, after).some(
      ([prev, next]) =>
        prev !== null && next !== null && !sameRange(prev, next),
    ) ??
      false)
  );
}

/** Pairs summaries by key; unmatched entries pair with `null` preserving order. */
export function pairByKey<T>(
  before: readonly T[],
  after: readonly T[],
  keyOf: (item: T) => string,
): [T | null, T | null][] {
  const afterByKey = new Map(after.map((item) => [keyOf(item), item]));
  const beforeKeys = new Set(before.map(keyOf));
  return [
    ...before.map((item): [T, T | null] => [
      item,
      afterByKey.get(keyOf(item)) ?? null,
    ]),
    ...after
      .filter((item) => !beforeKeys.has(keyOf(item)))
      .map((item): [null, T] => [null, item]),
  ];
}

/** Returns keys whose metric entry differs between `before` and `after`. */
export function diffMetricMap<TEntry>(
  before: Readonly<Record<string, TEntry>> | undefined,
  after: Readonly<Record<string, TEntry>> | undefined,
  absent: TEntry,
  same: (a: TEntry, b: TEntry) => boolean,
): { readonly key: string; readonly before: TEntry; readonly after: TEntry }[] {
  return sortedKeys([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
    .map((key) => ({
      key,
      before: before?.[key] ?? absent,
      after: after?.[key] ?? absent,
    }))
    .filter((entry) => !same(entry.before, entry.after));
}
