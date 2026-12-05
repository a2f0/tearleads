import type { RootJob } from "@tearleads/client-sdk";
import {
  useRoutedLayoutTier,
  useWindowRefreshMenuItem,
} from "@tearleads/windowing";
import { useCallback } from "react";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { formatRootTimestamp } from "../identities/rootDisplay";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import { JOB_HEALTH_LABELS } from "./jobDisplay";
import { useRootRequest } from "./useRootRequest";

const DATE = MINI_APP_TABLE_DATE_COLUMN_WIDTH;
const COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  { header: "Job", id: "job" },
  { header: "Schedule", id: "schedule", width: "12rem" },
  { header: "Status", id: "status", width: "9rem" },
  { header: "Last Run", id: "last-run", width: DATE },
  { header: "Next Run", id: "next-run", width: DATE },
];
// A phone has room for the job and its status; the detail has the rest.
const COMPACT_COLUMNS = COLUMNS.filter(
  (column) => column.id === "job" || column.id === "status",
);

function JobRow({
  compact,
  job,
  onSelectJob,
}: {
  compact: boolean;
  job: RootJob;
  onSelectJob: (jobId: string) => void;
}) {
  return (
    <MiniAppTableRow interactive onActivate={() => onSelectJob(job.id)}>
      <MiniAppTableCell>
        <MiniAppTableActionButton onClick={() => onSelectJob(job.id)}>
          {job.name}
        </MiniAppTableActionButton>
      </MiniAppTableCell>
      {!compact && (
        <MiniAppTableCell>
          <MiniAppTableText title={job.schedule.cron}>
            {job.schedule.description}
          </MiniAppTableText>
        </MiniAppTableCell>
      )}
      <MiniAppTableCell>
        <MiniAppTableText>{JOB_HEALTH_LABELS[job.health]}</MiniAppTableText>
      </MiniAppTableCell>
      {!compact && (
        <>
          <MiniAppTableCell>
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(job.lastRun?.startedAt)}
            </MiniAppTableText>
          </MiniAppTableCell>
          <MiniAppTableCell>
            <MiniAppTableText truncate={false}>
              {formatRootTimestamp(job.schedule.nextRunAt, "None")}
            </MiniAppTableText>
          </MiniAppTableCell>
        </>
      )}
    </MiniAppTableRow>
  );
}

/** Every scheduled job, with its schedule and how its latest run went. */
export function JobsView({
  onSelectJob,
}: {
  onSelectJob: (jobId: string) => void;
}) {
  const tearleads = useTearleads();
  const load = useCallback(() => tearleads.root.listJobs(), [tearleads]);
  const { refresh, state } = useRootRequest(load);
  const loading = state.status === "loading";
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  const compact = useRoutedLayoutTier() === "mobile";
  const columns = compact ? COMPACT_COLUMNS : COLUMNS;
  const jobs = state.data?.jobs ?? [];
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Jobs</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>
        Scheduled work the API runs on Cron triggers. Schedules are set in code
        and evaluated in UTC; open a job for its run history and output.
      </MiniAppStatus>
      {state.status === "failed" && (
        <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
      )}
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.list}>
        <MiniAppTable aria-label="Scheduled jobs" columns={columns}>
          {jobs.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={columns.length}>
              {loading ? "Loading jobs..." : "No scheduled jobs."}
            </MiniAppTableEmptyRow>
          ) : (
            jobs.map((job) => (
              <JobRow
                compact={compact}
                job={job}
                key={job.id}
                onSelectJob={onSelectJob}
              />
            ))
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
    </MiniAppSection>
  );
}
