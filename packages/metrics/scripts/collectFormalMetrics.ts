#!/usr/bin/env bun
/**
 * Incrementally records the formal verification surface on the last
 * first-parent commit of each day: TLA+ models, negative controls, recorded
 * TLC seconds, and abstraction maps; Lean files, theorems, and proof vectors;
 * Kani proofs, Bolero targets, and seed corpora. Each pending day is checked
 * out in one temporary detached worktree under os.tmpdir() and read as plain
 * files (`src/formal/formalInspect.ts`), with no compilation. Writes
 * `packages/metrics/data/formalVerification.json`; `--full` re-reads every day.
 * `bun run metrics:lines` runs this after the other histories; `bun run
 * metrics:formal` runs it alone.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCollectApiSurfaceArgs } from "../src/apiSurfaceLogic";
import type { DayCommitTarget } from "../src/collectLinesLogic";
import {
  type FormalSourceFile,
  inspectFormalSurface,
  isFormalSourcePath,
} from "../src/formal/formalInspect";
import {
  FORMAL_VERIFICATION_SCHEMA_VERSION,
  type FormalVerificationDay,
  findPendingFormalDays,
  formatFormalVerificationHistory,
  loadFormalVerificationHistory,
  mergeFormalDays,
} from "../src/formal/formalVerification";
import {
  checkoutRevision,
  listDailyCommitTargets,
  runCommand,
  withScratchWorktree,
} from "./gitHistory";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const outputPath = join(packageDir, "data", "formalVerification.json");

async function readFormalFiles(
  worktreeDir: string,
): Promise<FormalSourceFile[]> {
  const tracked = runCommand(
    "git",
    ["ls-files", "-z", "--", "formal", "packages/core/crates"],
    worktreeDir,
  )
    .split("\0")
    .filter(isFormalSourcePath);
  return Promise.all(
    tracked.map(async (path) => ({
      path,
      content: await readFile(join(worktreeDir, path), "utf8"),
    })),
  );
}

async function measureDays(
  worktreeDir: string,
  pending: readonly DayCommitTarget[],
): Promise<FormalVerificationDay[]> {
  const measured: FormalVerificationDay[] = [];
  for (const [index, target] of pending.entries()) {
    checkoutRevision(worktreeDir, target.revision);
    const surface = inspectFormalSurface(await readFormalFiles(worktreeDir));
    measured.push({ ...target, ...surface });
    if ((index + 1) % 25 === 0 || index + 1 === pending.length) {
      console.log(
        `Measured ${index + 1}/${pending.length} days (${target.date} @ ${target.revision.slice(0, 9)})`,
      );
    }
  }
  return measured;
}

async function readRecordedDays(
  full: boolean,
): Promise<readonly FormalVerificationDay[]> {
  if (full || !existsSync(outputPath)) return [];
  return (await loadFormalVerificationHistory(outputPath)).days;
}

export async function collectFormalMetrics(options: {
  readonly full: boolean;
}): Promise<void> {
  const targets = listDailyCommitTargets(repoRoot);
  const recorded = await readRecordedDays(options.full);
  const pending = findPendingFormalDays(targets, recorded, options.full);
  console.log(
    `Formal verification history: ${targets.length} commit days on HEAD (${pending.length} to measure).`,
  );
  const measured =
    pending.length === 0
      ? []
      : await withScratchWorktree(
          repoRoot,
          "tearleads-metrics-formal-",
          (worktreeDir) => measureDays(worktreeDir, pending),
        );
  const days = mergeFormalDays(targets, recorded, measured);
  if (
    measured.length === 0 &&
    days.length === recorded.length &&
    existsSync(outputPath)
  ) {
    console.log(
      `Formal verification history is already up to date (${outputPath}).`,
    );
    return;
  }
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(
    outputPath,
    formatFormalVerificationHistory({
      schemaVersion: FORMAL_VERIFICATION_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      days,
    }),
    "utf8",
  );
  const latest = days.at(-1);
  console.log(
    `Wrote ${days.length} days to ${outputPath}${latest ? ` (${latest.tla.registeredModels} TLA+ models, ${latest.lean.theorems} Lean theorems, ${latest.rust.kaniProofs} Kani proofs on ${latest.date})` : ""}.`,
  );
}

if (import.meta.main) {
  await collectFormalMetrics(parseCollectApiSurfaceArgs(process.argv.slice(2)));
}
