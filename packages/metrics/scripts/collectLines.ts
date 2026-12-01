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
} from "../src/codebaseLines";
import {
  type DayCommitTarget,
  findPendingTargets,
  selectLatestCommitsByDate,
  toCompactSplitMap,
} from "../src/collectLinesLogic";
import { summarizeTokeiOutput } from "../src/tokeiParser";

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
  return selectLatestCommitsByDate(raw);
}

async function readExistingHistory(filePath: string): Promise<{
  readonly generatedAt: string | null;
  readonly byDate: Map<string, CodebaseDaySnapshot>;
}> {
  if (!existsSync(filePath)) return { generatedAt: null, byDate: new Map() };
  const history = await loadCodebaseLinesHistory(filePath);
  return {
    generatedAt: history.generatedAt,
    byDate: new Map(history.days.map((day) => [day.date, day])),
  };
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
  const prior = fullRebuild
    ? { generatedAt: null, byDate: new Map<string, CodebaseDaySnapshot>() }
    : await readExistingHistory(defaultOutputPath);

  const pending = findPendingTargets(targets, prior.byDate);
  console.log(
    `Codebase line history: ${targets.length} commit days on HEAD (${pending.length} to measure, ${targets.length - pending.length} cached).`,
  );

  const newlyMeasured = await collectMissingDays(repoRoot, pending);
  for (const snapshot of newlyMeasured) {
    prior.byDate.set(snapshot.date, snapshot);
  }

  const orderedDays = targets
    .map((target) => prior.byDate.get(target.date))
    .filter((entry): entry is CodebaseDaySnapshot => entry !== undefined);

  const changed =
    newlyMeasured.length > 0 ||
    orderedDays.length !== prior.byDate.size ||
    prior.generatedAt === null;
  if (!changed) {
    console.log(
      `Codebase line history is already up to date (${defaultOutputPath}).`,
    );
    return;
  }

  const tokeiVersion = runCommand("tokei", ["--version"], repoRoot).trim();
  const history: CodebaseLinesHistory = {
    schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    tokeiVersion,
    days: orderedDays,
  };

  await mkdir(dirname(defaultOutputPath), { recursive: true });
  const dayLines = orderedDays.map((day) => `    ${JSON.stringify(day)}`);
  const formatted = [
    "{",
    `  "schemaVersion": ${history.schemaVersion},`,
    `  "generatedAt": ${JSON.stringify(history.generatedAt)},`,
    `  "tokeiVersion": ${JSON.stringify(tokeiVersion)},`,
    '  "days": [',
    dayLines.join(",\n"),
    "  ]",
    "}",
    "",
  ].join("\n");
  await writeFile(defaultOutputPath, formatted, "utf8");
  console.log(`Wrote ${orderedDays.length} days to ${defaultOutputPath}`);
}

await main();
