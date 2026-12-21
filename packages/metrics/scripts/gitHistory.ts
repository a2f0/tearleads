/**
 * Git helpers shared by the metrics collectors: first-parent commit days and
 * one temporary detached worktree for checking out historic revisions.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DayCommitTarget,
  selectLatestCommitsByDate,
} from "../src/collectLinesLogic";

export function runCommand(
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

/** The last first-parent commit of each day on `revision`, oldest first. */
export function listDailyCommitTargets(
  root: string,
  revision = "HEAD",
): DayCommitTarget[] {
  const raw = runCommand(
    "git",
    ["log", "--first-parent", "--format=%H %cs", revision],
    root,
  );
  return selectLatestCommitsByDate(raw);
}

/** Checks out `revision` in the scratch worktree and drops untracked files. */
export function checkoutRevision(worktreeDir: string, revision: string): void {
  runCommand(
    "git",
    ["checkout", "--detach", "--force", "--quiet", revision],
    worktreeDir,
  );
  runCommand("git", ["clean", "-fdq"], worktreeDir);
}

export async function withScratchWorktree<T>(
  root: string,
  prefix: string,
  run: (worktreeDir: string) => T | Promise<T>,
): Promise<T> {
  const tempParent = await mkdtemp(join(tmpdir(), prefix));
  const worktreeDir = join(tempParent, "checkout");
  try {
    runCommand(
      "git",
      ["worktree", "add", "--detach", "--quiet", worktreeDir, "HEAD"],
      root,
    );
    return await run(worktreeDir);
  } finally {
    try {
      runCommand("git", ["worktree", "remove", "--force", worktreeDir], root);
    } catch {
      // Fall through to rm below if worktree registration already cleared.
    }
    await rm(tempParent, { recursive: true, force: true });
  }
}
