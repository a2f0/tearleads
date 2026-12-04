import type {
  RootJobHealth,
  RootJobRunStatus,
} from "@tearleads/validators/response";

export const JOB_HEALTH_LABELS: Record<RootJobHealth, string> = {
  failing: "Failing",
  healthy: "Healthy",
  late: "Late",
  neverRun: "No runs recorded",
  running: "Running",
};

export const JOB_RUN_STATUS_LABELS: Record<RootJobRunStatus, string> = {
  abandoned: "Abandoned",
  failed: "Failed",
  running: "Running",
  succeeded: "Succeeded",
};

/** Milliseconds as the coarsest unit that still reads precisely. */
export function formatJobDuration(durationMs: number | null): string {
  if (durationMs === null) return "Not finished";
  if (durationMs < 1_000) return `${durationMs} ms`;
  // Each unit is chosen after rounding to its precision, so 59.95 s reads
  // 1 min 00 s rather than 60.0 s, and 119.6 s reads 2 min 00 s.
  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} min ${String(seconds).padStart(2, "0")} s`;
}

/** A step's counts as `key value` pairs, or None when it reported none. */
export function formatJobCounts(
  counts: Readonly<Record<string, number>>,
): string {
  const entries = Object.entries(counts);
  return entries.length === 0
    ? "None"
    : entries.map(([key, value]) => `${key} ${value}`).join(" · ");
}
