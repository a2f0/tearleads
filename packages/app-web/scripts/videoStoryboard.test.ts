import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTimelineManifest,
  formatSrtTimestamp,
  formatVttTimestamp,
  isVideoCutId,
  renderSrt,
  renderVtt,
  VIDEO_CUTS,
} from "../videos/storyboard";

const VIDEO_SCRIPTS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../docs/marketing/video-scripts.md",
);

interface ParsedScriptBeat {
  readonly id: string;
  readonly durationMs: number;
  readonly lowerThirdTitle: string;
  readonly lowerThirdSubtitle: string;
  readonly voiceover: string;
}

function parseTimecodeMs(clock: string): number {
  const [minutes, seconds] = clock.split(":").map(Number);
  if (
    minutes === undefined ||
    seconds === undefined ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds)
  ) {
    throw new Error(`Invalid timecode: ${clock}`);
  }
  return (minutes * 60 + seconds) * 1_000;
}

function parseScriptBeats(): Map<string, ParsedScriptBeat> {
  const markdown = readFileSync(VIDEO_SCRIPTS_PATH, "utf8");
  const beats = new Map<string, ParsedScriptBeat>();
  for (const line of markdown.split("\n")) {
    const match = line.match(
      /^\|\s*`(\d+:\d+)–(\d+:\d+)`\s*\|\s*`([a-z0-9-]+)`\s*\|\s*[^|]+\|\s*\*\*([^*]+)\*\*\s*—\s*([^|]+?)\s*\|\s*"([^"]+)"\s*\|$/u,
    );
    if (!match) continue;
    const [, start, end, id, title, subtitle, voiceover] = match;
    if (!start || !end || !id || !title || !subtitle || !voiceover) continue;
    beats.set(id, {
      id,
      durationMs: parseTimecodeMs(end) - parseTimecodeMs(start),
      lowerThirdTitle: title.trim(),
      lowerThirdSubtitle: subtitle.trim(),
      voiceover: voiceover.trim(),
    });
  }
  return beats;
}

describe("marketing video storyboard", () => {
  test("every cut defines unique beat IDs, positive holds matching target duration, and a valid poster beat", () => {
    for (const cut of Object.values(VIDEO_CUTS)) {
      expect(cut.beats.length).toBeGreaterThan(0);
      const ids = cut.beats.map((beat) => beat.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain(cut.posterBeatId);
      const totalHoldMs = cut.beats.reduce((sum, beat) => sum + beat.holdMs, 0);
      expect(totalHoldMs).toBe(cut.targetDurationMs);
      for (const beat of cut.beats) {
        expect(beat.holdMs).toBeGreaterThanOrEqual(1_000);
        expect(beat.lowerThirdTitle.trim().length).toBeGreaterThan(0);
        expect(beat.voiceover.trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("storyboard beats stay verbatim-synced with docs/marketing/video-scripts.md", () => {
    const scriptBeats = parseScriptBeats();
    for (const cut of Object.values(VIDEO_CUTS)) {
      for (const beat of cut.beats) {
        const parsed = scriptBeats.get(beat.id);
        expect(parsed).toBeDefined();
        expect(parsed?.durationMs).toBe(beat.holdMs);
        expect(parsed?.lowerThirdTitle).toBe(beat.lowerThirdTitle);
        expect(parsed?.lowerThirdSubtitle).toBe(beat.lowerThirdSubtitle);
        expect(parsed?.voiceover).toBe(beat.voiceover);
      }
    }
  });

  test("isVideoCutId validates known cuts only", () => {
    expect(isVideoCutId("hero-45s")).toBe(true);
    expect(isVideoCutId("walkthrough-90s")).toBe(true);
    expect(isVideoCutId("unknown")).toBe(false);
    expect(isVideoCutId("toString")).toBe(false);
  });

  test("formats SRT and WebVTT timestamps precisely", () => {
    expect(formatSrtTimestamp(0)).toBe("00:00:00,000");
    expect(formatVttTimestamp(0)).toBe("00:00:00.000");
    expect(formatSrtTimestamp(3_723_456)).toBe("01:02:03,456");
    expect(formatVttTimestamp(3_723_456)).toBe("01:02:03.456");
    expect(() => formatSrtTimestamp(-1)).toThrow(RangeError);
    expect(() => formatVttTimestamp(Number.NaN)).toThrow(RangeError);
  });

  test("buildTimelineManifest normalizes pre-roll offsets and enforces monotonicity", () => {
    const cut = VIDEO_CUTS["hero-45s"];
    const first = cut.beats[0];
    const second = cut.beats[1];
    const poster = cut.beats.find((b) => b.id === cut.posterBeatId);
    if (!first || !second || !poster) {
      throw new Error("Expected hero-45s beats");
    }

    const manifest = buildTimelineManifest(cut, 12_000, [
      { beat: first, rawStartMs: 12_000, rawEndMs: 18_000 },
      // Overlapping start gets clamped to previous beat's end.
      { beat: second, rawStartMs: 17_500, rawEndMs: 25_000 },
      { beat: poster, rawStartMs: 26_000, rawEndMs: 35_000 },
    ]);

    expect(manifest.clipStartMs).toBe(12_000);
    expect(manifest.durationMs).toBe(23_000);
    expect(manifest.beats[0]?.startMs).toBe(0);
    expect(manifest.beats[0]?.endMs).toBe(6_000);
    expect(manifest.beats[1]?.startMs).toBe(6_000);
    expect(manifest.beats[1]?.endMs).toBe(13_000);
    expect(manifest.beats[2]?.startMs).toBe(14_000);
    expect(manifest.beats[2]?.endMs).toBe(23_000);
    expect(manifest.posterOffsetMs).toBe(18_500);
  });

  test("renders valid SRT and WebVTT caption tracks", () => {
    const cut = VIDEO_CUTS["hero-45s"];
    const beat = cut.beats[0];
    if (!beat) throw new Error("Expected beat");
    const manifest = buildTimelineManifest(cut, 5_000, [
      { beat, rawStartMs: 5_000, rawEndMs: 11_000 },
    ]);

    const srt = renderSrt(manifest.beats);
    expect(srt).toBe(`1\n00:00:00,000 --> 00:00:06,000\n${beat.voiceover}\n`);

    const vtt = renderVtt(manifest.beats);
    expect(vtt).toBe(
      `WEBVTT\n\n${beat.id}\n00:00:00.000 --> 00:00:06.000\n${beat.voiceover}\n`,
    );
  });
});
