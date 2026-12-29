import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSharedVideoCaptureRecorded } from "../videos/sharedStore";
import {
  isVideoCutId,
  VIDEO_CUTS,
  type VideoCutId,
  type VideoTimelineManifest,
} from "../videos/storyboard";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

export const DEFAULT_FADE_MS = 400;

/** Resolves the video output directory from `VIDEO_OUTPUT_DIR`, defaulting to `<repoRoot>/.videos`. */
export function resolveVideosRoot(
  repoRoot = REPO_ROOT,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { VIDEO_OUTPUT_DIR } = env;
  const configured = VIDEO_OUTPUT_DIR?.trim();
  return configured
    ? path.resolve(repoRoot, configured)
    : path.join(repoRoot, ".videos");
}

function targetsLinkedSharedStore(
  videosRoot: string,
  repoRoot: string,
): boolean {
  const linkPath = path.join(repoRoot, ".videos");
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    const resolvedStore = realpathSync(linkPath);
    const resolvedTarget = realpathSync(videosRoot);
    const rel = path.relative(resolvedStore, resolvedTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

export interface AssembleVideoOptions {
  readonly cutId: VideoCutId;
  readonly videosRoot: string;
  readonly dryRun: boolean;
  readonly fadeMs: number;
}

export interface AssembleCommandPlan {
  readonly videoArgs: readonly string[];
  readonly posterArgs: readonly string[];
  readonly outputVideoPath: string;
  readonly outputPosterPath: string;
}

function formatSeconds(ms: number): string {
  return (Math.max(0, ms) / 1_000).toFixed(3);
}

/**
 * Builds deterministic ffmpeg invocations to trim Playwright's raw recording to
 * the exact first beat, encode H.264 MP4 with soft SRT subtitles, and extract a
 * still poster PNG.
 */
export function buildAssemblePlan(
  manifest: VideoTimelineManifest,
  cutDir: string,
  fadeMs = DEFAULT_FADE_MS,
): AssembleCommandPlan {
  if (!Number.isFinite(fadeMs) || fadeMs < 0) {
    throw new RangeError(
      `fadeMs must be a non-negative finite number: ${fadeMs}`,
    );
  }
  const rawInputPath = path.join(cutDir, "raw.webm");
  const captionsPath = path.join(cutDir, "captions.srt");
  const outputVideoPath = path.join(cutDir, `${manifest.cutId}.mp4`);
  const outputPosterPath = path.join(cutDir, "poster.png");

  const startSec = formatSeconds(manifest.clipStartMs);
  const durationSec = formatSeconds(manifest.durationMs);
  const clampedFadeMs = Math.min(fadeMs, Math.floor(manifest.durationMs / 4));
  const fadeSec = formatSeconds(clampedFadeMs);
  const fadeOutStartSec = formatSeconds(
    Math.max(0, manifest.durationMs - clampedFadeMs),
  );
  const { fps, width, height } = manifest.viewport;
  const videoFilter =
    clampedFadeMs > 0
      ? `fps=${fps},scale=${width}:${height}:flags=lanczos,fade=t=in:st=0:d=${fadeSec},fade=t=out:st=${fadeOutStartSec}:d=${fadeSec},format=yuv420p`
      : `fps=${fps},scale=${width}:${height}:flags=lanczos,format=yuv420p`;

  const videoArgs = [
    "-y",
    "-ss",
    startSec,
    "-t",
    durationSec,
    "-i",
    rawInputPath,
    "-i",
    captionsPath,
    "-map",
    "0:v:0",
    "-map",
    "1:0",
    "-vf",
    videoFilter,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-c:s",
    "mov_text",
    "-metadata:s:s:0",
    "language=eng",
    "-movflags",
    "+faststart",
    outputVideoPath,
  ];

  const posterSeekSec = formatSeconds(
    manifest.clipStartMs + manifest.posterOffsetMs,
  );
  const posterArgs = [
    "-y",
    "-ss",
    posterSeekSec,
    "-i",
    rawInputPath,
    "-frames:v",
    "1",
    "-update",
    "1",
    "-vf",
    `scale=${width}:${height}:flags=lanczos`,
    outputPosterPath,
  ];

  return {
    videoArgs,
    posterArgs,
    outputVideoPath,
    outputPosterPath,
  };
}

function requireFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index];
  if (!value) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseCutId(value: string): VideoCutId {
  if (!isVideoCutId(value)) {
    const known = Object.keys(VIDEO_CUTS).join(", ");
    throw new Error(`Unknown cut "${value}". Expected one of: ${known}`);
  }
  return value;
}

function parseFadeMs(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("Invalid value for --fade-ms");
  }
  return parsed;
}

export function parseAssembleArgs(
  argv: readonly string[],
  defaultVideosRoot = resolveVideosRoot(),
): AssembleVideoOptions {
  let cutId: VideoCutId = "hero-45s";
  let videosRoot = defaultVideosRoot;
  let dryRun = false;
  let fadeMs = DEFAULT_FADE_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--dry-run":
        dryRun = true;
        break;
      case "--cut":
        i += 1;
        cutId = parseCutId(requireFlagValue(argv, i, "--cut"));
        break;
      case "--videos-dir":
        i += 1;
        videosRoot = path.resolve(requireFlagValue(argv, i, "--videos-dir"));
        break;
      case "--fade-ms":
        i += 1;
        fadeMs = parseFadeMs(requireFlagValue(argv, i, "--fade-ms"));
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { cutId, videosRoot, dryRun, fadeMs };
}

function runFfmpeg(args: readonly string[]): void {
  const result = spawnSync("ffmpeg", args, { stdio: "inherit" });
  if (result.error) {
    throw new Error(
      `Failed to invoke ffmpeg (is it installed on PATH?): ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`ffmpeg exited with status ${result.status ?? "unknown"}`);
  }
}

function requireFiniteNumber(
  record: Record<string, unknown>,
  key: string,
  min: number,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`Invalid timeline manifest field "${key}".`);
  }
  return value;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid timeline manifest: expected object for ${label}.`);
  }
  return value as Record<string, unknown>;
}

/** Validates a parsed `timeline.json` before building `ffmpeg` arguments. */
export function parseTimelineManifest(raw: unknown): VideoTimelineManifest {
  const root = asRecord(raw, "root");
  const schemaVersion: unknown = Reflect.get(root, "schemaVersion");
  if (schemaVersion !== 1) {
    throw new Error(
      `Unsupported timeline manifest schemaVersion: ${String(schemaVersion)}`,
    );
  }
  const cutId: unknown = Reflect.get(root, "cutId");
  if (typeof cutId !== "string" || !isVideoCutId(cutId)) {
    throw new Error(`Invalid timeline manifest cutId: ${String(cutId)}`);
  }
  const title: unknown = Reflect.get(root, "title");
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error("Invalid timeline manifest title.");
  }
  const viewport = asRecord(Reflect.get(root, "viewport"), "viewport");
  const width = requireFiniteNumber(viewport, "width", 1);
  const height = requireFiniteNumber(viewport, "height", 1);
  const fps = requireFiniteNumber(viewport, "fps", 1);
  const clipStartMs = requireFiniteNumber(root, "clipStartMs", 0);
  const durationMs = requireFiniteNumber(root, "durationMs", 1);
  const posterOffsetMs = requireFiniteNumber(root, "posterOffsetMs", 0);
  const beats: unknown = Reflect.get(root, "beats");
  if (!Array.isArray(beats) || beats.length === 0) {
    throw new Error(
      "Invalid timeline manifest: beats must be a non-empty array.",
    );
  }
  return {
    schemaVersion: 1,
    cutId,
    title,
    viewport: { width, height, fps },
    clipStartMs,
    durationMs,
    posterOffsetMs,
    beats: beats as VideoTimelineManifest["beats"],
  };
}

export function assembleCut(
  options: AssembleVideoOptions,
  repoRoot = REPO_ROOT,
): AssembleCommandPlan {
  if (
    !options.dryRun &&
    targetsLinkedSharedStore(options.videosRoot, repoRoot)
  ) {
    assertSharedVideoCaptureRecorded(repoRoot);
  }
  const cutDir = path.join(options.videosRoot, options.cutId);
  const manifestPath = path.join(cutDir, "timeline.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Missing timeline manifest at ${manifestPath}. Run \`bun run agent-tool videos capture --apply\` first.`,
    );
  }
  const manifest = parseTimelineManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")),
  );
  if (manifest.cutId !== options.cutId) {
    throw new Error(
      `Timeline manifest cutId "${manifest.cutId}" does not match requested cut "${options.cutId}".`,
    );
  }
  const plan = buildAssemblePlan(manifest, cutDir, options.fadeMs);

  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          cutId: options.cutId,
          videoCommand: ["ffmpeg", ...plan.videoArgs],
          posterCommand: ["ffmpeg", ...plan.posterArgs],
        },
        null,
        2,
      ),
    );
    return plan;
  }

  runFfmpeg(plan.videoArgs);
  runFfmpeg(plan.posterArgs);
  console.log(`Assembled ${plan.outputVideoPath} and ${plan.outputPosterPath}`);
  return plan;
}

if (import.meta.main) {
  const options = parseAssembleArgs(process.argv.slice(2));
  assembleCut(options);
}
