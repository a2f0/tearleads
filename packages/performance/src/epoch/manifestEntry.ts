import type {
  EpochManifest,
  EpochManifestEntry,
  EpochSnapshot,
} from "./schema";

/**
 * The manifest with the snapshot's entry added, or replaced in place under
 * the sequence number it already had.
 */
export function upsertManifestEntry(
  manifest: EpochManifest,
  snapshot: EpochSnapshot,
  snapshotFile: string,
): EpochManifest {
  const existingIndex = manifest.entries.findIndex((e) => e.id === snapshot.id);
  const seq =
    existingIndex >= 0
      ? (manifest.entries[existingIndex]?.seq ?? existingIndex)
      : manifest.entries.length;
  const entry: EpochManifestEntry = {
    id: snapshot.id,
    seq,
    label: snapshot.label,
    kind: snapshot.kind,
    recordedAt: snapshot.recordedAt,
    revision: snapshot.revision,
    dirty: snapshot.dirty,
    ...(snapshot.pr !== undefined ? { pr: snapshot.pr } : {}),
    issues: snapshot.issues,
    snapshotFile,
    ...(snapshot.notes ? { notes: snapshot.notes } : {}),
    ...(snapshot.agent ? { agent: snapshot.agent } : {}),
    ...(snapshot.effort ? { effort: snapshot.effort } : {}),
  };
  const entries = [...manifest.entries];
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  return { ...manifest, entries };
}
