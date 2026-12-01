#!/usr/bin/env bun
/**
 * Incrementally collects historic daily codebase line counts using `tokei`
 * with the exact classification rules of `scripts/checks/countLines.ts`.
 *
 * Uses one temporary detached git worktree under os.tmpdir() and checks out
 * only days missing from `packages/metrics/data/codebaseLines.json` (or days
 * whose latest commit on HEAD has advanced).
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEBASE_LINES_SCHEMA_VERSION,
  type CodebaseDaySnapshot,
  type CodebaseLinesHistory,
  loadCodebaseLinesHistory,
  type SplitCounts,
} from "../src/codebaseLines";
import { type SplitLineStats, summarizeTokeiOutput } from "../src/tokeiParser";

interface DayCommitTarget {
  readonly date: string;
  readonly revision: string;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const defaultOutputPath = join(packageDir, "data", "codebaseLines.json");

function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  return execFileSync(command, [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 25 * 1_024 * 1_024,
  });
}

function listDailyCommitTargets(root: string): DayCommitTarget[] {
  const raw = runCommand(
    "git",
    ["log", "--first-parent", "--format=%H %cs", "HEAD"],
    root,
  );
  // git log emits newest-first, so the first commit seen for each date is the
  // last commit merged on that calendar day.
  const latestByDate = new Map<string, string>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [revision, date] = trimmed.split(" ");
    if (!revision || !date || latestByDate.has(date)) continue;
    latestByDate.set(date, revision);
  }
  return [...latestByDate.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([date, revision]) => ({ date, revision }));
}

async function readExistingDays(
  filePath: string,
): Promise<Map<string, CodebaseDaySnapshot>> {
  if (!existsSync(filePath)) return new Map();
  const history = await loadCodebaseLinesHistory(filePath);
  return new Map(history.days.map((day) => [day.date, day]));
}

function toCompactSplitMap(
  entries: Readonly<Record<string, SplitLineStats>>,
): Record<string, SplitCounts> {
  const out: Record<string, SplitCounts> = {};
  for (const [key, split] of Object.entries(entries)) {
    if (split.source.code + split.test.code === 0) continue;
    out[key] = [
      split.source.files,
      split.source.code,
      split.test.files,
      split.test.code,
    ];
  }
  return out;
}

function measureWorktree(
  worktreeDir: string,
  target: DayCommitTarget,
): CodebaseDaySnapshot {
  runCommand(
    "git",
    ["checkout", "--detach", "--force", "--quiet", target.revision],
    worktreeDir,
  );
  runCommand("git", ["clean", "-fdq"], worktreeDir);
  const tokeiJson = runCommand(
    "tokei",
    ["--output", "json", "--sort", "code", "--files"],
    worktreeDir,
  );
  const summary = summarizeTokeiOutput(tokeiJson, worktreeDir);
  return {
    date: target.date,
    revision: target.revision,
    source: summary.source,
    test: summary.test,
    modules: toCompactSplitMap(summary.modules),
    languages: toCompactSplitMap(summary.languages),
  };
}

async function collectMissingDays(
  root: string,
  pending: readonly DayCommitTarget[],
): Promise<CodebaseDaySnapshot[]> {
  if (pending.length === 0) return [];
  const tempParent = await mkdtemp(join(tmpdir(), "tearleads-metrics-lines-"));
  const worktreeDir = join(tempParent, "checkout");
  const measured: CodebaseDaySnapshot[] = [];

  try {
    const first = pending[0];
    if (!first) return [];
    runCommand(
      "git",
      ["worktree", "add", "--detach", "--quiet", worktreeDir, first.revision],
      root,
    );
    for (let index = 0; index < pending.length; index++) {
      const target = pending[index];
      if (!target) continue;
      measured.push(measureWorktree(worktreeDir, target));
      if ((index + 1) % 25 === 0 || index + 1 === pending.length) {
        console.log(
          `Measured ${index + 1}/${pending.length} days (${target.date} @ ${target.revision.slice(0, 9)})`,
        );
      }
    }
  } finally {
    try {
      runCommand("git", ["worktree", "remove", "--force", worktreeDir], root);
    } catch {
      // Fall through to rm below if worktree registration already cleared.
    }
    await rm(tempParent, { recursive: true, force: true });
  }
  return measured;
}

async function main(): Promise<void> {
  const fullRebuild = process.argv.includes("--full");
  const targets = listDailyCommitTargets(repoRoot);
  const existing = fullRebuild
    ? new Map<string, CodebaseDaySnapshot>()
    : await readExistingDays(defaultOutputPath);

  const pending = targets.filter(
    (target) => existing.get(target.date)?.revision !== target.revision,
  );
  console.log(
    `Codebase line history: ${targets.length} commit days on HEAD (${pending.length} to measure, ${targets.length - pending.length} cached).`,
  );

  const newlyMeasured = await collectMissingDays(repoRoot, pending);
  for (const snapshot of newlyMeasured) {
    existing.set(snapshot.date, snapshot);
  }

  const orderedDays = targets
    .map((target) => existing.get(target.date))
    .filter((entry): entry is CodebaseDaySnapshot => entry !== undefined);

  const history: CodebaseLinesHistory = {
    schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    days: orderedDays,
  };

  await mkdir(dirname(defaultOutputPath), { recursive: true });
  await writeFile(defaultOutputPath, `${JSON.stringify(history)}\n`, "utf8");
  console.log(`Wrote ${orderedDays.length} days to ${defaultOutputPath}`);
}

await main();
