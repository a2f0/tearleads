import type { RunClientSql, RunPayloadAudit } from "../canaries/report";
import { loadCompleteProfileReport } from "../profileRunner";
import type {
  ProfileCaptureFlagOptions,
  ProfileReportBase,
  ProfileRunBase,
  ProfileRunStatus,
  RunCaptureState,
} from "../profileSummary";
import type { StatementSummary } from "../statements/summary";
import type { ScenarioHttpSummary } from "./httpCapture";
import type { ScenarioSummary } from "./summary";

export type ScenarioRunStatus = ProfileRunStatus;

export type RunScenarioStatements = RunCaptureState<StatementSummary>;

export interface ScenarioRun extends ProfileRunBase {
  readonly scenario: string;
  readonly httpCapture: string;
  readonly http: ScenarioHttpSummary | null;
  readonly statements: RunScenarioStatements;
  readonly clientSql?: RunClientSql;
  readonly payloadAudit?: RunPayloadAudit;
}

export interface ScenarioReportOptions extends ProfileCaptureFlagOptions {
  readonly scenarios: readonly string[];
  readonly samples: number;
}

export interface ScenarioReport
  extends ProfileReportBase<
    "bob-and-alice-scenarios",
    ScenarioReportOptions,
    ScenarioSummary,
    ScenarioRun
  > {
  readonly schemaVersion: 1;
}

export const scenarioBoundary =
  "Multi-party bob-and-alice scenarios running real Tearleads SDK installs (in-memory SQLite + device HTTP proxies) against the in-process API (PGlite by default, no realtime hints)";

function isSavedScenarioReport(value: unknown): value is ScenarioReport {
  if (typeof value !== "object" || value === null) return false;
  const status: unknown = Reflect.get(value, "status");
  return (
    Reflect.get(value, "schemaVersion") === 1 &&
    Reflect.get(value, "scenario") === "bob-and-alice-scenarios" &&
    typeof Reflect.get(value, "runId") === "string" &&
    typeof Reflect.get(value, "revision") === "string" &&
    (status === "running" || status === "complete" || status === "failed") &&
    Array.isArray(Reflect.get(value, "summary")) &&
    Array.isArray(Reflect.get(value, "runs"))
  );
}

export function loadScenarioReport(path: string): Promise<ScenarioReport> {
  return loadCompleteProfileReport(
    path,
    isSavedScenarioReport,
    "bob-and-alice scenario report",
  );
}
