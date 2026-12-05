import type { RootJobsRoute } from "../routes";
import { JobDetailView } from "./JobDetailView";
import { JobRunView } from "./JobRunView";
import { JobsView } from "./JobsView";

/** The jobs list, one job with its run history, or one run's record. */
export function RootJobsContent({
  openJob,
  openJobRun,
  route,
}: {
  openJob: (jobId: string) => void;
  openJobRun: (jobId: string, runId: string) => void;
  route: RootJobsRoute;
}) {
  const { jobId, runId } = route;
  if (jobId === null) return <JobsView onSelectJob={openJob} />;
  return runId === null ? (
    <JobDetailView
      key={jobId}
      jobId={jobId}
      onSelectRun={(selected) => openJobRun(jobId, selected)}
    />
  ) : (
    <JobRunView key={runId} jobId={jobId} runId={runId} />
  );
}
