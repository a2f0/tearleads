import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { upsertManifestEntry } from "./manifestEntry";
import type { AnnotateOptions } from "./options";
import type { EpochSnapshot } from "./schema";
import {
  epochDir,
  loadAllSnapshots,
  loadManifest,
  resolveTargetEpoch,
  writeEpochViews,
} from "./storage";

/**
 * The snapshot with the given pull request, issues, or notes in place of its
 * own, in the key order `record` writes. What it measured, at which
 * revision, and when stay as they were.
 */
function annotatedSnapshot(
  snapshot: EpochSnapshot,
  options: AnnotateOptions,
): EpochSnapshot {
  const {
    schemaVersion,
    epoch,
    id,
    label,
    kind,
    recordedAt,
    revision,
    dirty,
    pr,
    issues,
    runtime,
    notes,
    agent,
    effort,
    ...sections
  } = snapshot;
  const nextPr = options.pr ?? pr;
  const nextNotes = options.notes ?? notes;
  const nextAgent = options.agent ?? agent;
  const nextEffort = options.effort ?? effort;
  return {
    schemaVersion,
    epoch,
    id,
    label,
    kind,
    recordedAt,
    revision,
    dirty,
    ...(nextPr !== undefined ? { pr: nextPr } : {}),
    issues: options.issues ?? issues,
    runtime,
    ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
    ...(nextAgent !== undefined ? { agent: nextAgent } : {}),
    ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    ...sections,
  };
}

/**
 * Runs `perf:epoch annotate`: a checkpoint is recorded before its pull
 * request exists, so its number, and a note written once the analysis has
 * been read, are added afterwards without sweeping again.
 */
export async function runAnnotateMode(
  options: AnnotateOptions,
  resultsDir: string,
  print: (text: string) => void,
): Promise<number> {
  const targetEpoch = await resolveTargetEpoch(resultsDir, options.epoch);
  const manifest = await loadManifest(resultsDir, targetEpoch);
  const snapshots = await loadAllSnapshots(resultsDir, manifest);
  const index = snapshots.findIndex((item) => item.id === options.id);
  const entry = manifest.entries.find((item) => item.id === options.id);
  const current = snapshots[index];
  if (!current || !entry) {
    throw new Error(
      `Epoch ${targetEpoch} has no snapshot '${options.id}' under ${resultsDir}.`,
    );
  }
  // The snapshot is written back from what the loader read of it, and the
  // loader keeps only the fields it knows. A file holding more (written by a
  // later version, or by hand) would lose them, so it is left alone.
  const path = join(epochDir(resultsDir, targetEpoch), entry.snapshotFile);
  const onDisk: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Bun.deepEquals(onDisk, current, true)) {
    throw new Error(
      `${path} holds fields this version does not read; annotating it would drop them.`,
    );
  }
  const snapshot = annotatedSnapshot(current, options);
  const updated = [...snapshots];
  updated[index] = snapshot;
  await writeEpochViews(
    resultsDir,
    upsertManifestEntry(manifest, snapshot, entry.snapshotFile),
    updated,
    { file: entry.snapshotFile, snapshot },
  );
  print(`Annotated Epoch ${targetEpoch} snapshot '${options.id}'.`);
  return 0;
}
