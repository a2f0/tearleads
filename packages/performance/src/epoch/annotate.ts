import { upsertManifestEntry } from "./manifestEntry";
import type { EpochOptions } from "./options";
import type { EpochSnapshot } from "./schema";
import {
  loadAllSnapshots,
  loadManifest,
  resolveTargetEpoch,
  writeEpochViews,
} from "./storage";

type AnnotateOptions = Extract<EpochOptions, { mode: "annotate" }>;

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
    ...sections
  } = snapshot;
  const nextPr = options.pr ?? pr;
  const nextNotes = options.notes ?? notes;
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
