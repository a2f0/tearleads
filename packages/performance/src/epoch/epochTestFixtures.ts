import { afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
