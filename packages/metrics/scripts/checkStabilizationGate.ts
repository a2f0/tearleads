#!/usr/bin/env bun
/**
 * Evaluates the post-#4643 roadmap stabilization gate (#4671 Item 5.1) against
 * first-parent Git history using hunk-level `git blame` for recent regressions
 * and generated-path exclusions for PR diff sizes.
 */

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateStabilizationGate,
  formatStabilizationGateReport,
  hasRecentRegressionLine,
  isFixSubject,
  type LineRange,
  type MeasuredCommit,
  parseBlameCommitterTimes,
  parseDiffBlameTargets,
  parseNumstatNonGeneratedLines,
  parseStabilizationGateArgs,
  type StabilizationGateCliOptions,
  type StabilizationGateReport,
} from "../src/stabilization/stabilizationGate";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(scriptDir, "..", "..", "..");
const BLAME_RANGES_PER_INVOCATION = 50;

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) {
      env[key] = value;
    }
  }
  return env;
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", ["-c", "log.showSignature=false", ...args], {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1_024 * 1_024,
  });
}

function hasParentCommit(repoRoot: string, sha: string): boolean {
  try {
    git(repoRoot, ["rev-parse", "--verify", "--quiet", `${sha}^`]);
    return true;
  } catch {
    return false;
  }
}

function blameFileRanges(
  repoRoot: string,
  parentRef: string,
  path: string,
  ranges: readonly LineRange[],
): number[] {
  const timestamps: number[] = [];
  for (
    let offset = 0;
    offset < ranges.length;
    offset += BLAME_RANGES_PER_INVOCATION
  ) {
    const batch = ranges.slice(offset, offset + BLAME_RANGES_PER_INVOCATION);
    const lineArgs = batch.flatMap((range) => [
      "-L",
      `${range.startLine},${range.endLine}`,
    ]);
    const blame = git(repoRoot, [
      "-c",
      "core.quotepath=false",
      "blame",
      "--porcelain",
      ...lineArgs,
      parentRef,
      "--",
      path,
    ]);
    timestamps.push(...parseBlameCommitterTimes(blame));
  }
  return timestamps;
}

function detectRecentRegression(
  repoRoot: string,
  sha: string,
  committedAtUnixSeconds: number,
  lookbackDays: number,
): boolean {
  if (!hasParentCommit(repoRoot, sha)) return false;
  const diff = git(repoRoot, [
    "-c",
    "core.quotepath=false",
    "show",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--format=",
    sha,
  ]);
  const fileTargets = parseDiffBlameTargets(diff);
  const parentRef = `${sha}^`;
  for (const { path, ranges } of fileTargets) {
    const blamedTimes = blameFileRanges(repoRoot, parentRef, path, ranges);
    if (
      hasRecentRegressionLine(committedAtUnixSeconds, blamedTimes, lookbackDays)
    ) {
      return true;
    }
  }
  return false;
}

export function measureStabilizationGate(
  repoRoot: string,
  options: StabilizationGateCliOptions,
): StabilizationGateReport {
  if (
    git(repoRoot, ["rev-parse", "--is-shallow-repository"]).trim() === "true"
  ) {
    throw new Error(
      "Shallow repository detected; fetch full history before running the stabilization gate",
    );
  }
  const tipTimestampRaw = git(repoRoot, [
    "show",
    "-s",
    "--format=%ct",
    options.ref,
  ]).trim();
  const asOfUnixSeconds = Number.parseInt(tipTimestampRaw, 10);
  if (!Number.isFinite(asOfUnixSeconds)) {
    throw new Error(`Could not resolve commit timestamp for ${options.ref}`);
  }
  const windowStartUnixSeconds = asOfUnixSeconds - options.windowDays * 86_400;
  const log = git(repoRoot, [
    "log",
    "--first-parent",
    `--since=${windowStartUnixSeconds}`,
    "--format=%H%x09%ct%x09%s",
    options.ref,
  ]);
  const commits: MeasuredCommit[] = [];
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    const [sha = "", timestampText = "", ...subjectParts] = line.split("\t");
    const committedAtUnixSeconds = Number.parseInt(timestampText, 10);
    if (!sha || !Number.isFinite(committedAtUnixSeconds)) continue;
    const subject = subjectParts.join("\t");
    const isFix = isFixSubject(subject);
    const numstat = git(repoRoot, [
      "-c",
      "core.quotepath=false",
      "show",
      "--numstat",
      "--find-renames",
      "--format=",
      sha,
    ]);
    const { totalLines, nonGeneratedLines } =
      parseNumstatNonGeneratedLines(numstat);
    const isRecentRegression =
      isFix &&
      detectRecentRegression(
        repoRoot,
        sha,
        committedAtUnixSeconds,
        options.regressionLookbackDays,
      );
    commits.push({
      sha,
      committedAtUnixSeconds,
      subject,
      isFix,
      isRecentRegression,
      totalLinesChanged: totalLines,
      nonGeneratedLinesChanged: nonGeneratedLines,
    });
  }

  const { ref, json: _json, strict: _strict, ...thresholds } = options;
  return evaluateStabilizationGate({
    ref,
    asOfUnixSeconds,
    commits,
    thresholds,
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "Usage: bun run metrics:stabilization-gate [options]",
        "",
        "Options:",
        "  --ref <git-ref>               First-parent ref to measure (default: HEAD)",
        "  --window-days <n>             Rolling window in days (default: 14)",
        "  --lookback-days <n>           Blame lookback for recent regressions (default: 14)",
        "  --min-prs <n>                 Minimum PR count in window (default: 10)",
        "  --max-regression-rate <0..1>  Max recent-regression share of PRs (default: 0.15)",
        "  --max-median-lines <n>        Max median non-generated diff lines (default: 800)",
        "  --max-p90-lines <n>           Max p90 non-generated diff lines (default: 2500)",
        "  --json                        Emit JSON report",
        "  --strict                      Exit 1 when any gate criterion is HOLD",
      ].join("\n"),
    );
    process.exit(0);
  }
  const options = parseStabilizationGateArgs(argv);
  const report = measureStabilizationGate(defaultRepoRoot, options);
  console.log(
    options.json
      ? JSON.stringify(report, null, 2)
      : formatStabilizationGateReport(report),
  );
  if (options.strict && !report.passed) {
    process.exit(1);
  }
}
