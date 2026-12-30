import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const baselinePath = "scripts/checks/sourceShapeBaseline.json";
// Lists the agent-tool managed skills, which the check excludes.
export const managedSkillsManifestPath = ".agent-tool-skills.json";
// Parent `mod.rs` files declare `#[cfg(test)] mod <name>;` gates that decide
// whether sibling engine files are test-only modules.
const engineSyncAdminModPattern =
  /^packages\/core\/crates\/tearleads-engine\/src\/(?:sync|admin)(?:\/.+)?\/mod\.rs$/;
// Keep each `git cat-file --batch` call well under the 128 MiB maxBuffer even
// when a baseline change triggers a full-tree snapshot scan.
const defaultReadBatchTargetBytes = 32 * 1024 * 1024;
const batchHeaderOverheadBytes = 128;

interface TreeBlob {
  readonly oid: string;
  readonly size: number;
}

export interface SourceShapeSnapshotOptions {
  readonly batchTargetBytes?: number;
}

function git(args: readonly string[], input?: string): Buffer {
  return execFileSync("git", args, { input, maxBuffer: 128 * 1024 * 1024 });
}

function paths(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter(Boolean).sort();
}

function commit(ref: string): string {
  return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
    .toString()
    .trim();
}

function snapshotRange(args: readonly string[]): {
  base: string;
  head: string;
} {
  if (args.length === 1 && args[0] === "--staged") {
    // write-tree rejects an unmerged index and pins its content for this scan.
    const head = git(["write-tree"]).toString().trim();
    const previous = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { encoding: "utf8" },
    );
    if (previous.status !== 0 && previous.status !== 1) {
      throw new Error(`Could not resolve HEAD: ${previous.stderr}`, {
        cause: previous.error,
      });
    }
    const base =
      previous.status === 0
        ? previous.stdout.trim()
        : git(["mktree"], "").toString().trim();
    return { base, head };
  }
  const range =
    args.length === 2 && args[0] === "--range"
      ? args[1]
      : args.length === 1 && args[0]?.startsWith("--range=")
        ? args[0].slice(8)
        : undefined;
  const match = range?.match(/^(.+?)(\.{2,3})([^.].*)$/);
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new Error(
      "Usage: lintSourceShape.ts [--staged | --range <base>..<head>]",
    );
  }
  const left = commit(match[1]);
  const head = commit(match[3]);
  const base =
    match[2] === "..."
      ? git(["merge-base", left, head]).toString().trim()
      : left;
  return { base, head };
}

function treeBlobs(tree: string): Map<string, TreeBlob> {
  const blobs = new Map<string, TreeBlob>();
  for (const entry of paths(git(["ls-tree", "-rzl", "--full-tree", tree]))) {
    const tab = entry.indexOf("\t");
    const parts = entry.slice(0, tab).trim().split(/\s+/);
    const kind = parts[1];
    const oid = parts[2];
    const size = Number(parts[3]);
    if (kind === "blob" && oid && Number.isSafeInteger(size) && size >= 0) {
      blobs.set(entry.slice(tab + 1), { oid, size });
    }
  }
  return blobs;
}

function readBlobBatch(
  oids: readonly string[],
  contents: Map<string, Buffer>,
): void {
  if (oids.length === 0) return;
  const output = git(["cat-file", "--batch"], `${oids.join("\n")}\n`);
  let offset = 0;
  for (const oid of oids) {
    const end = output.indexOf(10, offset);
    const header = output.toString("utf8", offset, end).split(" ");
    const size = Number(header[2]);
    if (
      end < 0 ||
      header[0] !== oid ||
      header[1] !== "blob" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      end + size + 1 >= output.length
    ) {
      throw new Error(`Could not read Git blob ${oid}`);
    }
    contents.set(oid, output.subarray(end + 1, end + 1 + size));
    offset = end + size + 2;
  }
}

function readBlobs(
  entries: readonly TreeBlob[],
  batchTargetBytes: number,
): { readonly batchCount: number; readonly contents: Map<string, Buffer> } {
  const contents = new Map<string, Buffer>();
  let batch: string[] = [];
  let batchBytes = 0;
  let batchCount = 0;
  for (const entry of entries) {
    const entryBytes = entry.size + batchHeaderOverheadBytes;
    if (batch.length > 0 && batchBytes + entryBytes > batchTargetBytes) {
      readBlobBatch(batch, contents);
      batchCount += 1;
      batch = [];
      batchBytes = 0;
    }
    batch.push(entry.oid);
    batchBytes += entryBytes;
  }
  if (batch.length > 0) {
    readBlobBatch(batch, contents);
    batchCount += 1;
  }
  return { batchCount, contents };
}

export function sourceShapeSnapshot(
  args: readonly string[],
  options?: SourceShapeSnapshotOptions,
) {
  if (args.length === 0) {
    const files = paths(git(["ls-files", "-z"]));
    return {
      allFiles: files.filter((filePath) => existsSync(filePath)),
      batchCount: 0,
      files,
      full: true,
      read: (path: string) =>
        existsSync(path) ? readFileSync(path) : undefined,
    };
  }
  const { base, head } = snapshotRange(args);
  // Disable rename detection so an old allowance is checked on deletion too.
  const changed = paths(
    git(["diff", "--name-only", "--no-renames", "-z", base, head, "--"]),
  );
  const blobs = treeBlobs(head);
  const allFiles = [...blobs.keys()].sort();
  // Both files decide what unchanged source is allowed, so either one changing
  // rechecks the whole snapshot.
  const full =
    changed.includes(baselinePath) ||
    changed.includes(managedSkillsManifestPath);
  const changedModDirs = full
    ? []
    : changed
        .filter((path) => engineSyncAdminModPattern.test(path))
        .map((path) => `${path.slice(0, path.lastIndexOf("/"))}/`);
  const modSiblings =
    changedModDirs.length === 0
      ? []
      : allFiles.filter(
          (path) =>
            path.endsWith(".rs") &&
            changedModDirs.some((dir) => path.startsWith(dir)),
        );
  const files = full
    ? [...new Set([...allFiles, ...changed])].sort()
    : [...new Set([...changed, ...modSiblings])].sort();
  const engineMods = allFiles.filter((path) =>
    engineSyncAdminModPattern.test(path),
  );
  const uniqueBlobs = new Map<string, TreeBlob>();
  for (const path of [
    ...files,
    ...engineMods,
    baselinePath,
    managedSkillsManifestPath,
  ]) {
    const blob = blobs.get(path);
    if (blob && !uniqueBlobs.has(blob.oid)) uniqueBlobs.set(blob.oid, blob);
  }
  const { batchCount, contents } = readBlobs(
    [...uniqueBlobs.values()],
    options?.batchTargetBytes ?? defaultReadBatchTargetBytes,
  );
  return {
    allFiles,
    batchCount,
    files,
    full,
    read: (path: string) => contents.get(blobs.get(path)?.oid ?? ""),
  };
}
