import type { Dirent } from "node:fs";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  type EpochIndexSummary,
  formatEpochTrendsMarkdown,
  formatResultsIndexMarkdown,
} from "./markdown";
import {
  CURRENT_EPOCH,
  EPOCH_SCHEMA_VERSION,
  type EpochEntryKind,
  type EpochManifest,
  type EpochManifestEntry,
  type EpochRuntimeInfo,
  type EpochSnapshot,
} from "./schema";
import {
  requireArray,
  requireBoolean,
  requireFiniteNumber,
  requireNullableString,
  requireNumberArray,
  requireObject,
  requireOptionalPositiveInt,
  requireOptionalString,
  requireString,
} from "./validate";
import {
  parseBaselinesSection,
  parseCanariesSection,
  parseHydrationSection,
  parseInventorySection,
  parsePlansSection,
  parseRealtimeSection,
  parseReloadSection,
  parseRotationsSection,
  parseScenariosSection,
} from "./validateSnapshot";

const epochDirPattern = /^epoch-([1-9]\d*)$/u;

export function epochDir(
  resultsDir: string,
  epoch: number = CURRENT_EPOCH,
): string {
  return join(resultsDir, `epoch-${epoch}`);
}

function manifestPath(resultsDir: string, epoch: number): string {
  return join(epochDir(resultsDir, epoch), "manifest.json");
}

function defaultManifest(epoch: number, now: string): EpochManifest {
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch,
    // The views put "Performance Epoch <n>:" before this, and their heading
    // must stay inside the Markdown line limit, so it carries no number.
    title: "Greenfield Protocol, Database & Realtime Optimization Pass",
    startedAt: now,
    description:
      "Structured longitudinal performance snapshots capturing schema, wire, API DB, client SQLite, query plan, multi-party scenario, and scaling probe metrics across greenfield optimization PRs.",
    entries: [],
  };
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

async function hasManifestFile(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function discoverEpochs(resultsDir: string): Promise<number[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(resultsDir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return [];
    throw error;
  }
  const candidates: number[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = epochDirPattern.exec(entry.name);
    if (!match?.[1]) continue;
    const epoch = Number.parseInt(match[1], 10);
    if (epoch >= CURRENT_EPOCH) candidates.push(epoch);
  }
  const present = await Promise.all(
    candidates.map(async (epoch) =>
      (await hasManifestFile(manifestPath(resultsDir, epoch))) ? epoch : null,
    ),
  );
  return present
    .filter((epoch): epoch is number => epoch !== null)
    .sort((a, b) => a - b);
}

export async function resolveTargetEpoch(
  resultsDir: string,
  explicitEpoch?: number,
): Promise<number> {
  if (explicitEpoch !== undefined) return explicitEpoch;
  const discovered = await discoverEpochs(resultsDir);
  return discovered.at(-1) ?? CURRENT_EPOCH;
}

function requireKind(
  record: Record<string, unknown>,
  path: string,
): EpochEntryKind {
  const kind = requireString(record, "kind", path);
  if (kind !== "baseline" && kind !== "checkpoint" && kind !== "final") {
    throw new Error(`${path} has invalid kind '${kind}'.`);
  }
  return kind;
}

function requireOptionalNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = requireOptionalString(record, key, path);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${path} field '${key}' must not be empty.`);
  }
  return trimmed;
}

function parseManifestEntry(
  raw: unknown,
  path: string,
  idx: number,
): EpochManifestEntry {
  const entry = requireObject(raw, `${path} entries[${idx}]`);
  const pr = requireOptionalPositiveInt(entry, "pr", path);
  const notes = requireOptionalString(entry, "notes", path);
  const agent = requireOptionalNonEmptyString(entry, "agent", path);
  const effort = requireOptionalNonEmptyString(entry, "effort", path);
  return {
    id: requireString(entry, "id", path),
    seq: requireFiniteNumber(entry, "seq", path),
    label: requireString(entry, "label", path),
    kind: requireKind(entry, path),
    recordedAt: requireString(entry, "recordedAt", path),
    revision: requireString(entry, "revision", path),
    dirty: requireBoolean(entry, "dirty", path),
    ...(pr !== undefined ? { pr } : {}),
    issues: requireNumberArray(entry, "issues", path),
    snapshotFile: requireString(entry, "snapshotFile", path),
    ...(notes !== undefined ? { notes } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function parseEpochManifest(
  raw: unknown,
  path: string,
  expectedEpoch: number,
): EpochManifest {
  const obj = requireObject(raw, path);
  if (
    Reflect.get(obj, "schemaVersion") !== EPOCH_SCHEMA_VERSION ||
    Reflect.get(obj, "epoch") !== expectedEpoch
  ) {
    throw new Error(`${path} is not a valid Epoch ${expectedEpoch} manifest.`);
  }
  const entries = requireArray(obj, "entries", path).map((entry, idx) =>
    parseManifestEntry(entry, path, idx),
  );
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) {
      throw new Error(
        `${path} contains duplicate manifest entry id '${entry.id}'.`,
      );
    }
    seenIds.add(entry.id);
  }
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch: expectedEpoch,
    title: requireString(obj, "title", path),
    startedAt: requireString(obj, "startedAt", path),
    description: requireString(obj, "description", path),
    entries,
  };
}

export async function loadManifest(
  resultsDir: string,
  epoch: number = CURRENT_EPOCH,
): Promise<EpochManifest> {
  const path = manifestPath(resultsDir, epoch);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return defaultManifest(epoch, new Date().toISOString());
    }
    throw error;
  }
  return parseEpochManifest(JSON.parse(raw), path, epoch);
}

function parseRuntime(raw: unknown, path: string): EpochRuntimeInfo {
  const runtime = requireObject(raw, `${path} runtime`);
  return {
    bun: requireString(runtime, "bun", path),
    platform: requireString(runtime, "platform", path),
    arch: requireString(runtime, "arch", path),
    cpu: requireNullableString(runtime, "cpu", path),
  };
}

function parseOptionalSections(
  obj: Record<string, unknown>,
  path: string,
): Pick<
  EpochSnapshot,
  | "inventory"
  | "canaries"
  | "scenarios"
  | "plans"
  | "reload"
  | "realtime"
  | "rotations"
  | "baselines"
  | "hydration"
> {
  const inventory = Reflect.get(obj, "inventory");
  const canaries = Reflect.get(obj, "canaries");
  const scenarios = Reflect.get(obj, "scenarios");
  const plans = Reflect.get(obj, "plans");
  const reload = Reflect.get(obj, "reload");
  const realtime = Reflect.get(obj, "realtime");
  const rotations = Reflect.get(obj, "rotations");
  const baselines = Reflect.get(obj, "baselines");
  const hydration = Reflect.get(obj, "hydration");
  return {
    ...(inventory !== undefined
      ? { inventory: parseInventorySection(inventory, path) }
      : {}),
    ...(canaries !== undefined
      ? { canaries: parseCanariesSection(canaries, path) }
      : {}),
    ...(scenarios !== undefined
      ? { scenarios: parseScenariosSection(scenarios, path) }
      : {}),
    ...(plans !== undefined ? { plans: parsePlansSection(plans, path) } : {}),
    ...(reload !== undefined
      ? { reload: parseReloadSection(reload, path) }
      : {}),
    ...(realtime !== undefined
      ? { realtime: parseRealtimeSection(realtime, path) }
      : {}),
    ...(rotations !== undefined
      ? { rotations: parseRotationsSection(rotations, path) }
      : {}),
    ...(baselines !== undefined
      ? { baselines: parseBaselinesSection(baselines, path) }
      : {}),
    ...(hydration !== undefined
      ? { hydration: parseHydrationSection(hydration, path) }
      : {}),
  };
}

function parseEpochSnapshot(
  raw: unknown,
  path: string,
  expectedEpoch: number,
): EpochSnapshot {
  const obj = requireObject(raw, path);
  if (
    Reflect.get(obj, "schemaVersion") !== EPOCH_SCHEMA_VERSION ||
    Reflect.get(obj, "epoch") !== expectedEpoch
  ) {
    throw new Error(`${path} is not a valid Epoch ${expectedEpoch} snapshot.`);
  }
  const pr = requireOptionalPositiveInt(obj, "pr", path);
  const notes = requireOptionalString(obj, "notes", path);
  const agent = requireOptionalNonEmptyString(obj, "agent", path);
  const effort = requireOptionalNonEmptyString(obj, "effort", path);
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch: expectedEpoch,
    id: requireString(obj, "id", path),
    label: requireString(obj, "label", path),
    kind: requireKind(obj, path),
    recordedAt: requireString(obj, "recordedAt", path),
    revision: requireString(obj, "revision", path),
    dirty: requireBoolean(obj, "dirty", path),
    ...(pr !== undefined ? { pr } : {}),
    issues: requireNumberArray(obj, "issues", path),
    runtime: parseRuntime(Reflect.get(obj, "runtime"), path),
    ...(notes !== undefined ? { notes } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...parseOptionalSections(obj, path),
  };
}

function resolveConfinedSnapshotPath(
  dir: string,
  snapshotFile: string,
): string {
  const resolvedDir = resolve(dir);
  const resolvedPath = resolve(resolvedDir, snapshotFile);
  const rel = relative(resolvedDir, resolvedPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Snapshot path '${snapshotFile}' escapes ${resolvedDir}.`);
  }
  return resolvedPath;
}

export async function loadAllSnapshots(
  resultsDir: string,
  manifest: EpochManifest,
): Promise<EpochSnapshot[]> {
  const dir = epochDir(resultsDir, manifest.epoch);
  return Promise.all(
    manifest.entries.map(async (entry) => {
      const path = resolveConfinedSnapshotPath(dir, entry.snapshotFile);
      const snapshot = parseEpochSnapshot(
        JSON.parse(await readFile(path, "utf8")),
        path,
        manifest.epoch,
      );
      if (snapshot.id !== entry.id) {
        throw new Error(
          `Snapshot ${path} id '${snapshot.id}' does not match manifest entry '${entry.id}'.`,
        );
      }
      return snapshot;
    }),
  );
}

function summarizeManifest(manifest: EpochManifest): EpochIndexSummary {
  const first = manifest.entries[0];
  const last = manifest.entries.at(-1);
  return {
    epoch: manifest.epoch,
    title: manifest.title,
    startedAt: manifest.startedAt,
    entryCount: manifest.entries.length,
    baselineRevision: first?.revision ?? null,
    latestRevision: last?.revision ?? null,
    latestId: last?.id ?? null,
    latestKind: last?.kind ?? null,
  };
}

interface SnapshotWriteInput {
  readonly file: string;
  readonly snapshot: EpochSnapshot;
}

export async function writeEpochViews(
  resultsDir: string,
  manifest: EpochManifest,
  snapshots: readonly EpochSnapshot[],
  snapshotWrite?: SnapshotWriteInput,
): Promise<void> {
  // Load and validate sibling epochs before mutating any file on disk.
  const discovered = await discoverEpochs(resultsDir);
  const allEpochs = [...new Set([...discovered, manifest.epoch])].sort(
    (a, b) => b - a,
  );
  const manifests = await Promise.all(
    allEpochs.map((epoch) =>
      epoch === manifest.epoch
        ? Promise.resolve(manifest)
        : loadManifest(resultsDir, epoch),
    ),
  );
  const latestManifest =
    manifests.find((item) => item.entries.length > 0) ??
    manifests[0] ??
    manifest;
  const latestSnapshots =
    latestManifest.epoch === manifest.epoch
      ? snapshots
      : await loadAllSnapshots(resultsDir, latestManifest);
  const summaries = manifests
    .filter((item) => item.entries.length > 0)
    .map(summarizeManifest);

  const trendsMarkdown = formatEpochTrendsMarkdown(manifest, snapshots);
  const readmeMarkdown = formatResultsIndexMarkdown(
    latestManifest,
    latestSnapshots,
    summaries,
  );

  const dir = epochDir(resultsDir, manifest.epoch);
  await mkdir(join(dir, "snapshots"), { recursive: true });
  if (snapshotWrite) {
    await writeFile(
      join(dir, snapshotWrite.file),
      `${JSON.stringify(snapshotWrite.snapshot, null, 2)}\n`,
      "utf8",
    );
  }
  await writeFile(
    manifestPath(resultsDir, manifest.epoch),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(join(dir, "TRENDS.md"), trendsMarkdown, "utf8");
  await writeFile(join(resultsDir, "README.md"), readmeMarkdown, "utf8");
}
