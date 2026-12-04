import type { RootJobRun } from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback } from "react";
import {
  MiniAppInfoHeading,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
} from "../../../components/mini-app/MiniAppTable";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { formatRootTimestamp } from "../identities/rootDisplay";
import { RootFacts } from "../organizations/RootFacts";
import { ROOT_TABLE_FRAME_CLASS_NAME } from "../tables/rootTableFrame";
import "./JobRun.css";
import {
  formatJobCounts,
  formatJobDuration,
  JOB_RUN_STATUS_LABELS,
} from "./jobDisplay";
import { useRootRequest } from "./useRootRequest";

const STEP_COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  { header: "Step", id: "step", width: "14rem" },
  { header: "Status", id: "status", width: "7rem" },
  { header: "Duration", id: "duration", width: "7rem" },
  { header: "Counts", id: "counts" },
];

function StepRows({ run }: { run: RootJobRun }) {
  if (run.steps.length === 0) {
    return (
      <MiniAppTableEmptyRow colSpan={STEP_COLUMNS.length}>
        {run.status === "running"
          ? "Steps are recorded when the run ends."
          : "No steps ran."}
      </MiniAppTableEmptyRow>
    );
  }
  return run.steps.map((step) => {
    const failure = step.error
      ? `${step.error.name}: ${step.error.message}`
      : step.failedItems > 0
        ? `${step.failedItems} item(s) failed`
        : null;
    return (
      <MiniAppTableRow key={step.name}>
        <MiniAppTableCell>
          <MiniAppTableText title={step.name}>{step.label}</MiniAppTableText>
        </MiniAppTableCell>
        <MiniAppTableCell>
          <MiniAppTableText>
            {step.status === "failed" ? "Failed" : "Succeeded"}
          </MiniAppTableText>
        </MiniAppTableCell>
        <MiniAppTableCell>
          <MiniAppTableText>
            {formatJobDuration(step.durationMs)}
          </MiniAppTableText>
        </MiniAppTableCell>
        <MiniAppTableCell>
          <MiniAppTableText truncate={false}>
            {failure ?? formatJobCounts(step.counts)}
          </MiniAppTableText>
        </MiniAppTableCell>
      </MiniAppTableRow>
    );
  });
}

function formatOutput(run: RootJobRun): string {
  return run.output.lines
    .map((line) => {
      const time = line.at.slice(11, 23);
      const step = line.step === null ? "" : ` [${line.step}]`;
      return `${time} ${line.level.toUpperCase()}${step} ${line.text}`;
    })
    .join("\n");
}

function RunOutput({ run }: { run: RootJobRun }) {
  const { lines, omittedLines } = run.output;
  return (
    <>
      <MiniAppInfoHeading>Output</MiniAppInfoHeading>
      {lines.length === 0 ? (
        <MiniAppStatus>
          {run.status === "running"
            ? "Output is recorded when the run ends."
            : "The steps wrote no console output."}
        </MiniAppStatus>
      ) : (
        <section aria-label="Run output">
          <pre className="root-console-job-output">{formatOutput(run)}</pre>
        </section>
      )}
      {omittedLines > 0 && (
        <MiniAppStatus>
          {omittedLines} more line(s) were dropped once the output reached its
          cap.
        </MiniAppStatus>
      )}
    </>
  );
}

/** One run: when it ran, how each step went, and what the steps logged. */
export function JobRunView({ jobId, runId }: { jobId: string; runId: string }) {
  const tearleads = useTearleads();
  const load = useCallback(
    () => tearleads.root.loadJobRun(jobId, runId),
    [jobId, runId, tearleads],
  );
  const { refresh, state } = useRootRequest(load);
  const loading = state.status === "loading";
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    refreshing: loading,
  });
  const run = state.data;
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Job run</h2>
      </MiniAppSectionHeading>
      {state.status === "failed" && (
        <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
      )}
      {run === null ? (
        loading && <MiniAppStatus>Loading run...</MiniAppStatus>
      ) : (
        <>
          <RootFacts
            label="Run"
            facts={[
              { label: "Status", value: JOB_RUN_STATUS_LABELS[run.status] },
              { label: "Job", value: run.jobId },
              {
                label: "Scheduled for",
                value: formatRootTimestamp(run.scheduledAt),
              },
              { label: "Started", value: formatRootTimestamp(run.startedAt) },
              {
                label: "Finished",
                value: formatRootTimestamp(run.finishedAt, "Not finished"),
              },
              { label: "Duration", value: formatJobDuration(run.durationMs) },
              { label: "Error", value: run.error ?? "None" },
              { label: "Run ID", value: run.id, copy: true },
            ]}
          />
          <MiniAppInfoHeading>Steps</MiniAppInfoHeading>
          <MiniAppTableFrame className={ROOT_TABLE_FRAME_CLASS_NAME.inset}>
            <MiniAppTable aria-label="Steps" columns={STEP_COLUMNS}>
              <StepRows run={run} />
            </MiniAppTable>
          </MiniAppTableFrame>
          <RunOutput run={run} />
        </>
      )}
    </MiniAppSection>
  );
}
