import type { RootJobRunSummary } from "@tearleads/client-sdk";
import type { RootJobRunFilter } from "@tearleads/validators/response";
import {
  MiniAppSelect,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  MiniAppTableActionButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { formatRootTimestamp } from "../identities/rootDisplay";
import type { useRootPage } from "../organizations/useRootPage";
import { RootLoadMore, RootTable } from "../tables/RootTable";
import { formatJobDuration, JOB_RUN_STATUS_LABELS } from "./jobDisplay";

export type JobRunHistoryFilter = RootJobRunFilter | "all";

const FILTER_OPTIONS: ReadonlyArray<{
  label: string;
  value: JobRunHistoryFilter;
}> = [
  { label: "All runs", value: "all" },
  { label: "Failed or abandoned", value: "failed" },
  { label: "Running", value: "running" },
  { label: "Succeeded", value: "succeeded" },
];

function isFilter(value: string): value is JobRunHistoryFilter {
  return FILTER_OPTIONS.some((option) => option.value === value);
}

const COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  { header: "Started", id: "started", width: MINI_APP_TABLE_DATE_COLUMN_WIDTH },
  { header: "Status", id: "status", width: "7rem" },
  { header: "Duration", id: "duration", width: "7rem" },
  { header: "Problem", id: "problem" },
];

function problem(run: RootJobRunSummary): string | null {
  if (run.failedSteps.length > 0) {
    return `Failed: ${run.failedSteps.join(", ")}`;
  }
  return run.error;
}

/** A job's runs, newest first, each opening its steps and output. */
export function JobRunHistory({
  filter,
  history,
  onFilterChange,
  onSelectRun,
}: {
  filter: JobRunHistoryFilter;
  history: ReturnType<typeof useRootPage<RootJobRunSummary>>;
  onFilterChange: (filter: JobRunHistoryFilter) => void;
  onSelectRun: (runId: string) => void;
}) {
  return (
    <>
      <MiniAppToolbar wrap>
        <MiniAppSelect
          aria-label="Runs to list"
          value={filter}
          onChange={(event) => {
            if (isFilter(event.target.value))
              onFilterChange(event.target.value);
          }}
        >
          {FILTER_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </MiniAppSelect>
      </MiniAppToolbar>
      <RootTable
        columns={COLUMNS}
        empty={history.loading ? "Loading runs..." : "No runs recorded."}
        frame="inset"
        label="Run history"
      >
        {history.items.map((run) => {
          const issue = problem(run);
          return (
            <MiniAppTableRow
              interactive
              key={run.id}
              onActivate={() => onSelectRun(run.id)}
            >
              <MiniAppTableCell>
                <MiniAppTableActionButton
                  onClick={() => onSelectRun(run.id)}
                  title={`Scheduled for ${formatRootTimestamp(run.scheduledAt)}`}
                >
                  {formatRootTimestamp(run.startedAt)}
                </MiniAppTableActionButton>
              </MiniAppTableCell>
              <MiniAppTableCell>
                <MiniAppTableText>
                  {JOB_RUN_STATUS_LABELS[run.status]}
                </MiniAppTableText>
              </MiniAppTableCell>
              <MiniAppTableCell>
                <MiniAppTableText>
                  {formatJobDuration(run.durationMs)}
                </MiniAppTableText>
              </MiniAppTableCell>
              <MiniAppTableCell>
                <MiniAppTableText
                  muted={issue === null}
                  title={issue ?? undefined}
                >
                  {issue ?? "None"}
                </MiniAppTableText>
              </MiniAppTableCell>
            </MiniAppTableRow>
          );
        })}
      </RootTable>
      <RootLoadMore label="Load more runs" page={history} />
    </>
  );
}
