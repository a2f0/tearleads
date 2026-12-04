import type { JobRunStore } from "../../jobs/runJob";
import { createJobRunStore, pruneJobRuns } from "../../workflows/jobs/jobRuns";
import type { ApiServiceRuntime } from "../runtime";

/** Where the Worker records each scheduled job run. */
export function jobRunStore(runtime: ApiServiceRuntime): JobRunStore {
  return createJobRunStore(runtime.db);
}

/** Prunes job runs past their retention; the storage job's last step. */
export function runJobRunRetention(
  runtime: ApiServiceRuntime,
  now: Date = new Date(),
): Promise<{ readonly deleted: number; readonly remaining: boolean }> {
  return pruneJobRuns(runtime.db, now);
}
