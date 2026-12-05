import type { RootJobRunSummary } from "@tearleads/client-sdk";
import type { RootJobRunFilter } from "@tearleads/validators/response";
import {
  MiniAppButton,
  MiniAppSelect,
  MiniAppToolbar,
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
import { formatRootTimestamp } from "../identities/rootDisplay";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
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
  loading,
  nextCursor,
  onFilterChange,
  onLoadMore,
  onSelectRun,
  runs,
}: {
  filter: JobRunHistoryFilter;
  loading: boolean;
  nextCursor: string | null;
  onFilterChange: (filter: JobRunHistoryFilter) => void;
  onLoadMore: () => void;
  onSelectRun: (runId: string) => void;
  runs: ReadonlyArray<RootJobRunSummary>;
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
      <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
        <MiniAppTable aria-label="Run history" columns={COLUMNS}>
          {runs.length === 0 ? (
            <MiniAppTableEmptyRow colSpan={COLUMNS.length}>
              {loading ? "Loading runs..." : "No runs recorded."}
            </MiniAppTableEmptyRow>
          ) : (
            runs.map((run) => {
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
            })
          )}
        </MiniAppTable>
      </MiniAppTableFrame>
      {nextCursor !== null && (
        <MiniAppToolbar>
          <MiniAppButton disabled={loading} onClick={onLoadMore}>
            Load more runs
          </MiniAppButton>
        </MiniAppToolbar>
      )}
    </>
  );
}
