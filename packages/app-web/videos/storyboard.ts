/**
 * Canonical marketing video cut definitions, beat metadata, and pure subtitle
 * (.srt / .vtt) and timeline manifest builders.
 *
 * Beat copy and hold durations stay aligned with
 * docs/marketing/video-scripts.md (enforced by scripts/videoStoryboard.test.ts)
 * so automated Playwright captures emit synced captions alongside raw video
 * recordings.
 */

export type VideoCutId = "hero-45s" | "walkthrough-90s";

export interface VideoBeat {
  readonly id: string;
  readonly lowerThirdTitle: string;
  readonly lowerThirdSubtitle: string;
  readonly voiceover: string;
  /** Target dwell time (ms) derived directly from the script timecodes. */
  readonly holdMs: number;
}

export interface VideoCutDefinition {
  readonly id: VideoCutId;
  readonly title: string;
  readonly targetDurationMs: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** Beat ID used when extracting the still poster image. */
  readonly posterBeatId: string;
  readonly beats: readonly VideoBeat[];
}

export interface RecordedBeat {
  readonly id: string;
  readonly lowerThirdTitle: string;
  readonly lowerThirdSubtitle: string;
  readonly voiceover: string;
  /** Offset from the trimmed clip start (ms). */
  readonly startMs: number;
  /** End offset from the trimmed clip start (ms). */
  readonly endMs: number;
}

export type VideoViewport = {
  width: number;
  height: number;
  fps: number;
};

export type VideoTimelineManifest = {
  schemaVersion: 1;
  cutId: VideoCutId;
  title: string;
  viewport: VideoViewport;
  /** Offset in the raw Playwright WebM where the cut starts (ms). */
  clipStartMs: number;
  /** Trimmed clip duration (ms). */
  durationMs: number;
  /** Offset from clip start where the poster frame should be extracted (ms). */
  posterOffsetMs: number;
  beats: readonly RecordedBeat[];
};

export interface RawBeatTiming {
  readonly beat: VideoBeat;
  readonly rawStartMs: number;
  readonly rawEndMs: number;
}

type BeatRow = readonly [
  id: string,
  lowerThirdTitle: string,
  lowerThirdSubtitle: string,
  voiceover: string,
  holdMs: number,
];

function createCut(
  id: VideoCutId,
  title: string,
  targetDurationMs: number,
  posterBeatId: string,
  rows: readonly BeatRow[],
): VideoCutDefinition {
  return {
    id,
    title,
    targetDurationMs,
    width: 1440,
    height: 900,
    fps: 30,
    posterBeatId,
    beats: rows.map(
      ([beatId, lowerThirdTitle, lowerThirdSubtitle, voiceover, holdMs]) => ({
        id: beatId,
        lowerThirdTitle,
        lowerThirdSubtitle,
        voiceover,
        holdMs,
      }),
    ),
  };
}

export const VIDEO_CUTS: Readonly<Record<VideoCutId, VideoCutDefinition>> = {
  "hero-45s": createCut(
    "hero-45s",
    "Tearleads — Hero Overview (45s)",
    45_000,
    "hero-authorship",
    [
      [
        "hero-vault",
        "Tearleads",
        "Encrypted on your device",
        "Notes, contacts, files, and household records—encrypted on your device from the moment you open the app.",
        6_000,
      ],
      [
        "hero-record",
        "Structured Records",
        "Licenses, passports, insurance, and trackers",
        "No email or password needed. Keep structured records with tailored fields and images beside your notes.",
        7_000,
      ],
      [
        "hero-calendar",
        "Calendar",
        "Shared schedules and vault date overlays",
        "Track shared schedules and upcoming document dates in one offline-first workspace that works without a connection.",
        8_000,
      ],
      [
        "hero-authorship",
        "Verified Authorship",
        "See who wrote every line",
        "When you share a folder with family or teammates, Tearleads shows who wrote every line and set every field.",
        9_000,
      ],
      [
        "hero-backup",
        "Yours to Keep",
        "Password-protected local backups",
        "Export a password-protected backup of your database and files anytime, with your recovery phrase in your hands.",
        8_000,
      ],
      [
        "hero-cta",
        "Free on your device",
        "Sync from $5/mo · 7-day free trial · tearleads.com",
        "Free on your device on macOS, Linux, and the web. Add encrypted sync from five dollars a month at tearleads.com.",
        7_000,
      ],
    ],
  ),
  "walkthrough-90s": createCut(
    "walkthrough-90s",
    "Tearleads — Shared Workspace and Authorship Walkthrough (90s)",
    90_000,
    "walk-note-blame",
    [
      [
        "walk-explorer",
        "One Encrypted Tree",
        "Folders, notes, files, and records",
        "Tearleads organizes everything in one encrypted folder tree on your device—from daily notes to passports, vehicles, and medical trackers.",
        10_000,
      ],
      [
        "walk-nested",
        "Nested Sharing",
        "Grants compose down the folder tree",
        "Share a folder with a group like Family, and access composes cleanly down nested subfolders without managing individual file links.",
        12_000,
      ],
      [
        "walk-note-blame",
        "Character-Level Blame",
        "Every edit tied to a verified contributor",
        "Open Document Info on any shared note to inspect verified authorship: every character is highlighted by who wrote it, alongside each contributor's edit count.",
        14_000,
      ],
      [
        "walk-note-history",
        "Replayable History",
        "Step through every contributor's changes",
        "Step backward through History to see how a note evolved over time, with an activity lane for every contributor who added to it.",
        12_000,
      ],
      [
        "walk-record-blame",
        "Record Attribution",
        "Field-by-field accountability",
        "Attribution extends beyond prose. On structured records like an insurance policy, Tearleads tracks who set each individual field.",
        12_000,
      ],
      [
        "walk-calendar",
        "Shared Calendar",
        "Offline month, week, day, and agenda views",
        "Shared calendars live inside the same encrypted folders, bringing recurring events and document expiration dates into one local view.",
        12_000,
      ],
      [
        "walk-org-grants",
        "Org Manager",
        "Roster, groups, and folder grants",
        "In Org Manager, manage your roster, groups, and read, write, or admin grants—backed by signed policies your devices verify locally.",
        10_000,
      ],
      [
        "walk-closing",
        "Try the Live Demo",
        "demo.tearleads.com · tearleads.com",
        "Explore the two-pane live demo without signing up at demo.tearleads.com, or start free on your device at tearleads.com.",
        8_000,
      ],
    ],
  ),
};

export function isVideoCutId(value: string): value is VideoCutId {
  return Object.hasOwn(VIDEO_CUTS, value);
}

function splitTimestamp(
  totalMs: number,
): readonly [string, string, string, string] {
  if (!Number.isFinite(totalMs) || totalMs < 0) {
    throw new RangeError(
      `Timestamp must be a non-negative finite number: ${totalMs}`,
    );
  }
  const rounded = Math.round(totalMs);
  const hours = String(Math.floor(rounded / 3_600_000)).padStart(2, "0");
  const minutes = String(Math.floor((rounded % 3_600_000) / 60_000)).padStart(
    2,
    "0",
  );
  const seconds = String(Math.floor((rounded % 60_000) / 1_000)).padStart(
    2,
    "0",
  );
  const millis = String(rounded % 1_000).padStart(3, "0");
  return [hours, minutes, seconds, millis];
}

export function formatSrtTimestamp(ms: number): string {
  const [hours, minutes, seconds, millis] = splitTimestamp(ms);
  return `${hours}:${minutes}:${seconds},${millis}`;
}

export function formatVttTimestamp(ms: number): string {
  const [hours, minutes, seconds, millis] = splitTimestamp(ms);
  return `${hours}:${minutes}:${seconds}.${millis}`;
}

/**
 * Builds a normalized timeline manifest from raw Playwright wall-clock offsets.
 * Guarantees monotonically increasing, non-overlapping beat intervals anchored
 * at `clipStartMs`.
 */
export function buildTimelineManifest(
  cut: VideoCutDefinition,
  clipStartMs: number,
  rawBeats: readonly RawBeatTiming[],
): VideoTimelineManifest {
  if (!Number.isFinite(clipStartMs) || clipStartMs < 0) {
    throw new RangeError(`Invalid clipStartMs: ${clipStartMs}`);
  }
  if (rawBeats.length === 0) {
    throw new RangeError(`Cut "${cut.id}" must record at least one beat.`);
  }

  let previousEndMs = 0;
  const beats: RecordedBeat[] = rawBeats.map(
    ({ beat, rawStartMs, rawEndMs }) => {
      const startMs = Math.max(
        previousEndMs,
        Math.round(rawStartMs - clipStartMs),
      );
      const endMs = Math.max(startMs + 250, Math.round(rawEndMs - clipStartMs));
      previousEndMs = endMs;
      return {
        id: beat.id,
        lowerThirdTitle: beat.lowerThirdTitle,
        lowerThirdSubtitle: beat.lowerThirdSubtitle,
        voiceover: beat.voiceover,
        startMs,
        endMs,
      };
    },
  );

  const durationMs = beats[beats.length - 1]?.endMs ?? 0;
  const posterBeat =
    beats.find((beat) => beat.id === cut.posterBeatId) ?? beats[0];
  const posterOffsetMs = posterBeat
    ? Math.round((posterBeat.startMs + posterBeat.endMs) / 2)
    : 0;

  return {
    schemaVersion: 1,
    cutId: cut.id,
    title: cut.title,
    viewport: {
      width: cut.width,
      height: cut.height,
      fps: cut.fps,
    },
    clipStartMs: Math.round(clipStartMs),
    durationMs,
    posterOffsetMs,
    beats,
  };
}

/** Formats beat voiceover lines as a standard SubRip (.srt) caption track. */
export function renderSrt(beats: readonly RecordedBeat[]): string {
  return `${beats
    .map(
      (beat, index) =>
        `${index + 1}\n${formatSrtTimestamp(beat.startMs)} --> ${formatSrtTimestamp(beat.endMs)}\n${beat.voiceover}`,
    )
    .join("\n\n")}\n`;
}

/** Formats beat voiceover lines as a WebVTT (.vtt) caption track. */
export function renderVtt(beats: readonly RecordedBeat[]): string {
  const cues = beats
    .map(
      (beat) =>
        `${beat.id}\n${formatVttTimestamp(beat.startMs)} --> ${formatVttTimestamp(beat.endMs)}\n${beat.voiceover}`,
    )
    .join("\n\n");
  return `WEBVTT\n\n${cues}\n`;
}
