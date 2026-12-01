#!/usr/bin/env bun
/**
 * Incrementally collects historic daily codebase line counts using `tokei`
 * with the exact classification rules of `scripts/checks/countLines.ts`, plus
 * the size before and after every cleanup pass (a `deslopify-refactor` or
 * `greenfield-reset` pull request; see `classifyCleanupSubject`).
 *
 * Uses one temporary detached git worktree under os.tmpdir() and checks out
 * only revisions missing from `packages/metrics/data/codebaseLines.json`
 * (or days whose latest commit on HEAD has advanced).
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CleanupPass,
  CODEBASE_LINES_SCHEMA_VERSION,
  type CodebaseDaySnapshot,
  type CodebaseLinesHistory,
  loadCodebaseLinesHistory,
} from "../src/codebaseLines";
import {
  applyPassAttribution,
  type CleanupPassTarget,
  type DayCommitTarget,
  findPendingPassTargets,
  findPendingTargets,
  parseCollectLinesArgs,
  selectCleanupPassTargets,
  selectLatestCommitsByDate,
  toCompactSplitMap,
} from "../src/collectLinesLogic";
import {
  type ParsedTokeiSummary,
  summarizeTokeiOutput,
} from "../src/tokeiParser";
import { formatAgentEffort } from "../src/web";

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

function listCleanupPassTargets(root: string): CleanupPassTarget[] {
  const raw = runCommand(
    "git",
    ["log", "--first-parent", "--format=%H%x09%P%x09%cs%x09%s", "HEAD"],
    root,
  );
  return selectCleanupPassTargets(raw);
}

interface PriorHistory {
  readonly generatedAt: string | null;
  readonly byDate: Map<string, CodebaseDaySnapshot>;
  readonly passesByRevision: Map<string, CleanupPass>;
}

function emptyHistory(): PriorHistory {
  return { generatedAt: null, byDate: new Map(), passesByRevision: new Map() };
}

async function readExistingHistory(filePath: string): Promise<PriorHistory> {
  if (!existsSync(filePath)) return emptyHistory();
  const history = await loadCodebaseLinesHistory(filePath);
  return {
    generatedAt: history.generatedAt,
    byDate: new Map(history.days.map((day) => [day.date, day])),
    passesByRevision: new Map(
      history.cleanupPasses.map((pass) => [pass.revision, pass]),
    ),
  };
}

/** Measures revisions in one scratch worktree, once per revision. */
type RevisionMeter = (revision: string) => ParsedTokeiSummary;

function createRevisionMeter(worktreeDir: string): RevisionMeter {
  const cache = new Map<string, ParsedTokeiSummary>();
  return (revision) => {
    const cached = cache.get(revision);
    if (cached) return cached;
    runCommand(
      "git",
      ["checkout", "--detach", "--force", "--quiet", revision],
      worktreeDir,
    );
    runCommand("git", ["clean", "-fdq"], worktreeDir);
    const tokeiJson = runCommand(
      "tokei",
      ["--output", "json", "--sort", "code", "--files"],
      worktreeDir,
    );
    const summary = summarizeTokeiOutput(tokeiJson, worktreeDir);
    cache.set(revision, summary);
    return summary;
  };
}

async function withScratchWorktree<T>(
  root: string,
  run: (measure: RevisionMeter) => T,
): Promise<T> {
  const tempParent = await mkdtemp(join(tmpdir(), "tearleads-metrics-lines-"));
  const worktreeDir = join(tempParent, "checkout");
  try {
    runCommand(
      "git",
      ["worktree", "add", "--detach", "--quiet", worktreeDir, "HEAD"],
      root,
    );
    return run(createRevisionMeter(worktreeDir));
  } finally {
    try {
      runCommand("git", ["worktree", "remove", "--force", worktreeDir], root);
    } catch {
      // Fall through to rm below if worktree registration already cleared.
    }
    await rm(tempParent, { recursive: true, force: true });
  }
}

function measureDays(
  measure: RevisionMeter,
  pending: readonly DayCommitTarget[],
): CodebaseDaySnapshot[] {
  return pending.map((target, index) => {
    const summary = measure(target.revision);
    if ((index + 1) % 25 === 0 || index + 1 === pending.length) {
      console.log(
        `Measured ${index + 1}/${pending.length} days (${target.date} @ ${target.revision.slice(0, 9)})`,
      );
    }
    return {
      date: target.date,
      revision: target.revision,
      source: summary.source,
      test: summary.test,
      modules: toCompactSplitMap(summary.modules),
      languages: toCompactSplitMap(summary.languages),
    };
  });
}

function measurePasses(
  measure: RevisionMeter,
  pending: readonly CleanupPassTarget[],
): CleanupPass[] {
  return pending.map((target) => {
    const before = measure(target.parent);
    const after = measure(target.revision);
    console.log(
      `Measured ${target.kind} pass #${target.pr} (${target.date} @ ${target.revision.slice(0, 9)})`,
    );
    return {
      kind: target.kind,
      pr: target.pr,
      date: target.date,
      revision: target.revision,
      parent: target.parent,
      subject: target.subject,
      before: { source: before.source, test: before.test },
      after: { source: after.source, test: after.test },
    };
  });
}

function formatHistory(history: CodebaseLinesHistory): string {
  const entries = (items: readonly unknown[]) =>
    items.map((item) => `    ${JSON.stringify(item)}`).join(",\n");
  return [
    "{",
    `  "schemaVersion": ${history.schemaVersion},`,
    `  "generatedAt": ${JSON.stringify(history.generatedAt)},`,
    `  "tokeiVersion": ${JSON.stringify(history.tokeiVersion)},`,
    '  "days": [',
    entries(history.days),
    "  ],",
    '  "cleanupPasses": [',
    entries(history.cleanupPasses),
    "  ]",
    "}",
    "",
  ].join("\n");
}

async function readExistingHistoryOrEmpty(
  filePath: string,
): Promise<PriorHistory> {
  try {
    return await readExistingHistory(filePath);
  } catch (error) {
    console.warn(
      `Ignoring unreadable existing history during --full rebuild: ${error instanceof Error ? error.message : String(error)}`,
    );
    return emptyHistory();
  }
}

function formatPassAttribution(pass: CleanupPass): string {
  const label = formatAgentEffort(pass.agent, pass.effort);
  return label ? ` [${label}]` : "";
}

function printPasses(passes: readonly CleanupPass[]): void {
  for (const pass of passes) {
    const before = pass.before.source.code + pass.before.test.code;
    const after = pass.after.source.code + pass.after.test.code;
    const delta = after - before;
    console.log(
      `  ${pass.date} ${pass.kind} #${pass.pr}: ${before} -> ${after} code lines (${delta > 0 ? "+" : ""}${delta})${formatPassAttribution(pass)}`,
    );
  }
}

async function main(): Promise<void> {
  const options = parseCollectLinesArgs(process.argv.slice(2));
  const dayTargets = listDailyCommitTargets(repoRoot);
  const passTargets = listCleanupPassTargets(repoRoot);
  const existingOnDisk = options.full
    ? await readExistingHistoryOrEmpty(defaultOutputPath)
    : await readExistingHistory(defaultOutputPath);
  const prior = options.full ? emptyHistory() : existingOnDisk;

  const pendingDays = findPendingTargets(dayTargets, prior.byDate);
  const pendingPasses = findPendingPassTargets(
    passTargets,
    prior.passesByRevision,
  );
  console.log(
    `Codebase line history: ${dayTargets.length} commit days on HEAD (${pendingDays.length} to measure), ${passTargets.length} cleanup passes (${pendingPasses.length} to measure).`,
  );

  const measured =
    pendingDays.length + pendingPasses.length === 0
      ? { days: [], passes: [] }
      : await withScratchWorktree(repoRoot, (measure) => ({
          days: measureDays(measure, pendingDays),
          passes: measurePasses(measure, pendingPasses),
        }));
  for (const snapshot of measured.days) {
    prior.byDate.set(snapshot.date, snapshot);
  }
  for (const pass of measured.passes) {
    prior.passesByRevision.set(pass.revision, pass);
  }

  const orderedDays = dayTargets
    .map((target) => prior.byDate.get(target.date))
    .filter((entry): entry is CodebaseDaySnapshot => entry !== undefined);
  const rawOrderedPasses = passTargets
    .map((target) => prior.passesByRevision.get(target.revision))
    .filter((entry): entry is CleanupPass => entry !== undefined);
  const { passes: orderedPasses, updatedCount } = applyPassAttribution({
    passes: rawOrderedPasses,
    newlyMeasuredRevisions: new Set(
      measured.passes
        .filter((pass) => !existingOnDisk.passesByRevision.has(pass.revision))
        .map((pass) => pass.revision),
    ),
    priorPassesByRevision: existingOnDisk.passesByRevision,
    ...(options.agent !== undefined ? { agent: options.agent } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    targetPrs: options.prs,
  });
  printPasses(orderedPasses);

  const changed =
    measured.days.length + measured.passes.length > 0 ||
    updatedCount > 0 ||
    orderedDays.length !== prior.byDate.size ||
    orderedPasses.length !== prior.passesByRevision.size ||
    prior.generatedAt === null;
  if (!changed) {
    console.log(
      `Codebase line history is already up to date (${defaultOutputPath}).`,
    );
    return;
  }

  const history: CodebaseLinesHistory = {
    schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    tokeiVersion: runCommand("tokei", ["--version"], repoRoot).trim(),
    days: orderedDays,
    cleanupPasses: orderedPasses,
  };

  await mkdir(dirname(defaultOutputPath), { recursive: true });
  await writeFile(defaultOutputPath, formatHistory(history), "utf8");
  console.log(
    `Wrote ${orderedDays.length} days and ${orderedPasses.length} cleanup passes to ${defaultOutputPath}`,
  );
}

await main();
