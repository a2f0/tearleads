import { afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import {
  CURRENT_EPOCH,
  EPOCH_SCHEMA_VERSION,
  type EpochSnapshot,
} from "./schema";

type EpochCommandHost = NonNullable<Parameters<typeof runEpochCommand>[1]>;

/** Registers an `afterEach` cleanup hook and returns a temp-dir factory. */
export function useEpochTempDir(prefix: string): () => Promise<string> {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return async () => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

export interface RecordPlansInput {
  readonly id: string;
  readonly label: string;
  readonly plansPath: string;
  readonly epoch?: number;
  readonly kind?: "baseline" | "checkpoint" | "final";
  readonly extraArgs?: readonly string[];
}

export function recordPlansSnapshot(
  host: EpochCommandHost,
  input: RecordPlansInput,
): Promise<number> {
  const args = [
    "record",
    ...(input.epoch !== undefined ? ["--epoch", String(input.epoch)] : []),
    "--id",
    input.id,
    "--label",
    input.label,
    ...(input.kind ? ["--kind", input.kind] : []),
    "--plans",
    input.plansPath,
    ...(input.extraArgs ?? []),
  ];
  return runEpochCommand(args, host);
}

export async function createEpochPlansWorkspace(
  makeTempDir: () => Promise<string>,
  sortQueryCounts: readonly number[],
  options: Omit<SamplePlansOptions, "sortQueries"> = {},
) {
  const dir = await makeTempDir();
  const resultsDir = join(dir, "results");
  const planPaths = sortQueryCounts.map((_, idx) =>
    join(dir, `plans-${idx}.json`),
  );
  await Promise.all(
    sortQueryCounts.map((sortQueries, idx) => {
      const path = planPaths[idx];
      if (!path) throw new Error(`missing plan path for index ${idx}`);
      return writeSamplePlansReport(path, { ...options, sortQueries });
    }),
  );
  const out: string[] = [];
  const host: EpochCommandHost = {
    repoRoot: dir,
    resultsDir,
    print: (line) => out.push(line),
  };
  return { dir, resultsDir, planPaths, out, host };
}

export function createEpochSnapshotBase(
  overrides: Partial<EpochSnapshot> = {},
): EpochSnapshot {
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch: CURRENT_EPOCH,
    id: "000-base",
    label: "Base",
    kind: "baseline",
    recordedAt: "2026-12-01T00:00:00.000Z",
    revision: "a".repeat(40),
    dirty: false,
    issues: [],
    runtime: { bun: "1.5.0", platform: "darwin", arch: "arm64", cpu: null },
    ...overrides,
  };
}

export interface SamplePlansOptions {
  readonly sortQueries: number;
  readonly revision?: string;
  readonly dirty?: boolean;
  readonly planned?: number;
  readonly skipped?: number;
  readonly includePlans?: boolean;
  readonly warnings?: readonly { readonly kind: string }[];
}

export function writeSamplePlansReport(
  path: string,
  options: SamplePlansOptions,
): Promise<void> {
  const {
    sortQueries,
    revision = "a".repeat(40),
    dirty = false,
    planned = 23,
    skipped = 2,
    includePlans = false,
    warnings = [{ kind: "Sort" }, { kind: "Materialize" }],
  } = options;
  return writeFile(
    path,
    JSON.stringify({
      scenario: "postgres-query-plans",
      revision,
      dirty,
      summary: {
        inspected: 25,
        planned,
        skipped,
        seqScanQueries: 0,
        sortQueries,
        plans:
          includePlans && sortQueries > 0
            ? [
                {
                  sql: "select * from t order by x",
                  count: 100,
                  status: "planned",
                  nodeTypes: ["Sort"],
                  warnings,
                },
              ]
            : [],
      },
    }),
  );
}

export function sampleCanaryReport(overrides: Record<string, unknown>) {
  return {
    schemaVersion: 2,
    scenario: "request-volume-canaries",
    startedAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:01:00.000Z",
    status: "complete",
    revision: "53819b364",
    dirty: false,
    runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64", cpu: "M2" },
    boundary: "test",
    summary: [],
    ...overrides,
  };
}
