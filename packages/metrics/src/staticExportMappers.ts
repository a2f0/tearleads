/**
 * Shared public dataset container type and explicit allowlist projection
 * mappers for `/data/*.json` static exports. Every exported record is built
 * through an explicit compile-time key allowlist so private or unvalidated
 * properties (such as `rawSnapshot`) can never leak into static JSON output.
 */

import type { ApiSurfaceHistory } from "./apiSurface";
import type { CiTimingsSummary, DeliverySummary } from "./ciDeliveryTypes";
import type { CodebaseLinesHistory } from "./codebaseLines";
import type { CodeHealthHistory } from "./codeHealthTypes";
import type { EngineWorkerLedger } from "./engineWorker";
import { readWireWaste } from "./epochHotspots";
import type { EpochLedger } from "./epochs";
import type { FormalVerificationHistory } from "./formalVerification";
import type { UnifiedMilestone } from "./milestones";
import type { ReviewsSummary } from "./reviewsTypes";
import type { RustCoreBenchmarkLedger } from "./rustCore";

/** Shared public dataset bundle consumed by site renderers, pulse, badges, and exports. */
export interface MetricsDatasets {
  readonly epochs: EpochLedger;
  readonly codebase: CodebaseLinesHistory;
  readonly codeHealth?: CodeHealthHistory | undefined;
  readonly apiSurface: ApiSurfaceHistory;
  readonly formal?: FormalVerificationHistory | undefined;
  readonly rustCore: RustCoreBenchmarkLedger;
  readonly engineWorker?: EngineWorkerLedger | undefined;
  readonly ciTimings?: CiTimingsSummary | undefined;
  readonly delivery?: DeliverySummary | undefined;
  readonly reviews?: ReviewsSummary | undefined;
}

/** Reconstruct an object containing strictly the listed compile-time keys (omitting undefined). */
function pickAllowed<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function projectEpochsExport(ledger: EpochLedger, schemaVersion: 1) {
  return {
    schemaVersion,
    latestRecordedAt: ledger.latestRecordedAt,
    epochs: ledger.epochs.map((group) => ({
      ...pickAllowed(group, ["epoch", "title", "startedAt", "status"]),
      checkpointCount: group.checkpoints.length,
    })),
    checkpoints: ledger.checkpoints.map((cp) => ({
      ...pickAllowed(cp, [
        "key",
        "epoch",
        "id",
        "seq",
        "shortName",
        "label",
        "kind",
        "recordedAt",
        "revision",
        "pr",
        "agent",
        "effort",
      ]),
      issues: [...cp.issues],
      values: { ...cp.values },
      wireWaste: Object.fromEntries(readWireWaste(cp)),
      topApiRoutes: cp.topApiRoutes.map((route) =>
        pickAllowed(route, [
          "route",
          "requests",
          "statements",
          "lockHoldStatements",
        ]),
      ),
    })),
  };
}

export function projectCodebaseExport(history: CodebaseLinesHistory) {
  return {
    ...pickAllowed(history, ["schemaVersion", "generatedAt", "tokeiVersion"]),
    days: history.days.map((day) => ({
      date: day.date,
      revision: day.revision,
      source: { ...day.source },
      test: { ...day.test },
      ...(day.generated ? { generated: { ...day.generated } } : {}),
      modules: { ...day.modules },
      languages: { ...day.languages },
    })),
    cleanupPasses: history.cleanupPasses.map((pass) => ({
      ...pickAllowed(pass, [
        "kind",
        "pr",
        "date",
        "revision",
        "parent",
        "subject",
        "agent",
        "effort",
      ]),
      before: {
        source: { ...pass.before.source },
        test: { ...pass.before.test },
      },
      after: {
        source: { ...pass.after.source },
        test: { ...pass.after.test },
      },
    })),
  };
}

export function projectApiSurfaceExport(history: ApiSurfaceHistory) {
  return {
    schemaVersion: history.schemaVersion,
    generatedAt: history.generatedAt,
    days: history.days.map((day) => ({
      date: day.date,
      revision: day.revision,
      endpoints: day.endpoints,
      added: [...day.added],
      removed: [...day.removed],
    })),
  };
}

export function projectFormalExport(history: FormalVerificationHistory) {
  return {
    schemaVersion: history.schemaVersion,
    generatedAt: history.generatedAt,
    days: history.days.map((day) => ({
      date: day.date,
      revision: day.revision,
      tla: { ...day.tla },
      lean: { ...day.lean },
      rust: { ...day.rust },
    })),
  };
}

export function projectRustCoreExport(ledger: RustCoreBenchmarkLedger) {
  return {
    schemaVersion: ledger.schemaVersion,
    updatedAt: ledger.updatedAt,
    runs: ledger.runs.map((run) => ({
      ...pickAllowed(run, [
        "id",
        "label",
        "recordedAt",
        "revision",
        "pr",
        "geoMeanSpeedup",
        "activeGeoMeanSpeedup",
        "totalJsMs",
        "totalRustWasmMs",
        "totalActiveMs",
      ]),
      runtime: { ...run.runtime },
      wasm: pickAllowed(run.wasm, ["rawBytes", "gzipBytes", "initMs"]),
      suites: run.suites.map((suite) => pickAllowed(suite, ["id", "label"])),
      operations: run.operations.map((op) =>
        pickAllowed(op, [
          "id",
          "suite",
          "slice",
          "label",
          "unit",
          "jsBaselineMs",
          "rustWasmMs",
          "activeCryptoMs",
          "speedup",
          "activeSpeedup",
          "activeBackend",
        ]),
      ),
    })),
  };
}

export function projectEngineWorkerExport(ledger: EngineWorkerLedger) {
  return {
    schemaVersion: ledger.schemaVersion,
    updatedAt: ledger.updatedAt,
    checkpoints: ledger.checkpoints.map((cp) => ({
      ...pickAllowed(cp, [
        "id",
        "label",
        "pr",
        "recordedAt",
        "revision",
        "cpu",
        "loadAverage1m",
        "coldRuns",
      ]),
      assets: cp.assets.map((a) =>
        pickAllowed(a, ["label", "rawBytes", "gzipBytes"]),
      ),
      stack: { ...cp.stack },
      browsers: cp.browsers.map((b) => ({
        ...pickAllowed(b, ["browser", "browserVersion", "tableCount"]),
        coldOpen: { ...b.coldOpen },
        coldMigrate: { ...b.coldMigrate },
        coldTotal: { ...b.coldTotal },
        queries: {
          indexedLookup: { ...b.queries.indexedLookup },
          listDocuments: { ...b.queries.listDocuments },
          searchDocuments: { ...b.queries.searchDocuments },
          readDocument: { ...b.queries.readDocument },
        },
        saveDocumentTx: { ...b.saveDocumentTx },
        memory: { ...b.memory },
      })),
      ...(cp.wasmSize
        ? {
            wasmSize: {
              core: {
                ...cp.wasmSize.core,
                crates: cp.wasmSize.core.crates.map((c) => ({ ...c })),
              },
              engine: {
                ...cp.wasmSize.engine,
                crates: cp.wasmSize.engine.crates.map((c) => ({ ...c })),
              },
            },
          }
        : {}),
    })),
  };
}

export function projectMilestonesExport(
  milestones: readonly UnifiedMilestone[],
  generatedAt: string,
  schemaVersion: 1,
) {
  return {
    schemaVersion,
    generatedAt,
    milestones: milestones.map((m) =>
      pickAllowed(m, [
        "id",
        "date",
        "label",
        "shortLabel",
        "category",
        "pr",
        "description",
        "source",
      ]),
    ),
  };
}

export function projectReviewsExport(summary: ReviewsSummary) {
  const base = {
    schemaVersion: summary.schemaVersion,
    generatedAt: summary.generatedAt,
    newestEventAt: summary.newestEventAt,
    repositories: [...summary.repositories],
    agentToolVersionCoverage: {
      liveRuns: summary.agentToolVersionCoverage.liveRuns,
      liveWithVersion: summary.agentToolVersionCoverage.liveWithVersion,
      versions: { ...summary.agentToolVersionCoverage.versions },
    },
    totals: { ...summary.totals },
    groups: summary.groups.map((g) => ({ ...g })),
    daily: summary.daily.map((d) => ({ ...d })),
    failuresByReason: { ...summary.failuresByReason },
    blockingByRound: summary.blockingByRound.map((r) => ({ ...r })),
    recentPrs: summary.recentPrs.map((pr) => ({
      ...pr,
      reviewers: [...pr.reviewers],
    })),
  };
  if (summary.schemaVersion === 2) {
    return {
      ...base,
      callerReviewerMatrix: summary.callerReviewerMatrix.map((c) => ({ ...c })),
      byDiffSize: summary.byDiffSize.map((d) => ({ ...d })),
      retryStats: { ...summary.retryStats },
      turnaround: { ...summary.turnaround },
      byRepository: summary.byRepository.map((r) => ({ ...r })),
      runRows: summary.runRows.map((row) => [...row]),
    };
  }
  return base;
}
