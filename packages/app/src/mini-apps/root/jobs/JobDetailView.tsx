import type { RootJob } from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useState } from "react";
import {
  MiniAppInfoHeading,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppInfoRow,
  MiniAppInfoTable,
} from "../../../components/mini-app/MiniAppTable";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { formatRootTimestamp } from "../identities/rootDisplay";
import { RootFacts } from "../organizations/RootFacts";
import { useRootPage } from "../organizations/useRootPage";
import { JobRunHistory, type JobRunHistoryFilter } from "./JobRunHistory";
import { JOB_HEALTH_LABELS, JOB_RUN_STATUS_LABELS } from "./jobDisplay";
import { useRootRequest } from "./useRootRequest";

function JobFacts({ job }: { job: RootJob }) {
  const { lastRun, schedule } = job;
  return (
    <RootFacts
      label={`${job.name} schedule`}
      facts={[
        { label: "Status", value: JOB_HEALTH_LABELS[job.health] },
        { label: "Schedule", value: schedule.description },
        { label: "Cron (UTC)", value: schedule.cron, copy: true },
        {
          label: "Next run",
          value: formatRootTimestamp(schedule.nextRunAt, "None"),
        },
        {
          label: "Last run",
          value: lastRun
            ? `${formatRootTimestamp(lastRun.startedAt)} · ${JOB_RUN_STATUS_LABELS[lastRun.status]}`
            : "Never",
        },
        {
          label: "Last success",
          value: formatRootTimestamp(job.lastSucceededAt),
        },
        { label: "Last failure", value: formatRootTimestamp(job.lastFailedAt) },
      ]}
    />
  );
}

function JobSteps({ job }: { job: RootJob }) {
  return (
    <MiniAppInfoTable aria-label={`${job.name} steps`}>
      <tbody>
        {job.steps.map((step, index) => (
          <MiniAppInfoRow key={step.name} label={`${index + 1}. ${step.label}`}>
            {step.description}
          </MiniAppInfoRow>
        ))}
      </tbody>
    </MiniAppInfoTable>
  );
}

/** One job: its schedule, its steps, and its run history. */
export function JobDetailView({
  jobId,
  onSelectRun,
}: {
  jobId: string;
  onSelectRun: (runId: string) => void;
}) {
  const tearleads = useTearleads();
  const loadJobs = useCallback(() => tearleads.root.listJobs(), [tearleads]);
  const { refresh: refreshJob, state } = useRootRequest(loadJobs);
  const [filter, setFilter] = useState<JobRunHistoryFilter>("all");
  const requestRuns = useCallback(
    async (cursor: string | null) => {
      const result = await tearleads.root.listJobRuns(jobId, {
        ...(filter === "all" ? {} : { status: filter }),
        ...(cursor === null ? {} : { cursor }),
      });
      return result.ok
        ? {
            ok: true as const,
            data: {
              items: result.data.runs,
              nextCursor: result.data.nextCursor,
            },
          }
        : result;
    },
    [filter, jobId, tearleads],
  );
  const history = useRootPage(requestRuns);
  const loading = state.status === "loading" || history.loading;
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: () => {
      refreshJob();
      history.refresh();
    },
    refreshing: loading,
  });
  const job = state.data?.jobs.find((candidate) => candidate.id === jobId);
  const unknownJob = state.status === "loaded" && !job;
  // An unknown job's history fails too; its own notice says why, once.
  const error =
    state.status === "failed"
      ? state.message
      : unknownJob
        ? null
        : history.error;
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>{job?.name ?? "Job"}</h2>
      </MiniAppSectionHeading>
      {job && <MiniAppStatus>{job.description}</MiniAppStatus>}
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {unknownJob && (
        <MiniAppStatus tone="error">
          No scheduled job is named {jobId}.
        </MiniAppStatus>
      )}
      {job && (
        <>
          <JobFacts job={job} />
          <MiniAppInfoHeading>Steps</MiniAppInfoHeading>
          <JobSteps job={job} />
        </>
      )}
      <MiniAppInfoHeading>Runs</MiniAppInfoHeading>
      <JobRunHistory
        filter={filter}
        loading={history.loading}
        nextCursor={history.nextCursor}
        onFilterChange={setFilter}
        onLoadMore={history.loadMore}
        onSelectRun={onSelectRun}
        runs={history.items}
      />
    </MiniAppSection>
  );
}
