import { describe, expect, test } from "bun:test";
import {
  buildTimelineManifest,
  formatSrtTimestamp,
  formatVttTimestamp,
  isVideoCutId,
  renderSrt,
  renderVtt,
  VIDEO_CUTS,
} from "../videos/storyboard";

describe("marketing video storyboard", () => {
  test("every cut defines unique beat IDs, positive holds, and a valid poster beat", () => {
    for (const cut of Object.values(VIDEO_CUTS)) {
      expect(cut.beats.length).toBeGreaterThan(0);
      const ids = cut.beats.map((beat) => beat.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain(cut.posterBeatId);
      for (const beat of cut.beats) {
        expect(beat.holdMs).toBeGreaterThanOrEqual(1_000);
        expect(beat.lowerThirdTitle.trim().length).toBeGreaterThan(0);
        expect(beat.voiceover.trim().length).toBeGreaterThan(0);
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
      { beat: first, rawStartMs: 12_000, rawEndMs: 16_500 },
      // Overlapping start gets clamped to previous beat's end.
      { beat: second, rawStartMs: 16_100, rawEndMs: 21_500 },
      { beat: poster, rawStartMs: 22_000, rawEndMs: 28_000 },
    ]);

    expect(manifest.clipStartMs).toBe(12_000);
    expect(manifest.durationMs).toBe(16_000);
    expect(manifest.beats[0]?.startMs).toBe(0);
    expect(manifest.beats[0]?.endMs).toBe(4_500);
    expect(manifest.beats[1]?.startMs).toBe(4_500);
    expect(manifest.beats[1]?.endMs).toBe(9_500);
    expect(manifest.beats[2]?.startMs).toBe(10_000);
    expect(manifest.beats[2]?.endMs).toBe(16_000);
    // Poster offset sits at the midpoint of the poster beat (10_000..16_000 -> 13_000).
    expect(manifest.posterOffsetMs).toBe(13_000);
  });

  test("renders valid SRT and WebVTT caption tracks", () => {
    const cut = VIDEO_CUTS["hero-45s"];
    const beat = cut.beats[0];
    if (!beat) throw new Error("Expected beat");
    const manifest = buildTimelineManifest(cut, 5_000, [
      { beat, rawStartMs: 5_000, rawEndMs: 9_500 },
    ]);

    const srt = renderSrt(manifest.beats);
    expect(srt).toBe(`1\n00:00:00,000 --> 00:00:04,500\n${beat.voiceover}\n`);

    const vtt = renderVtt(manifest.beats);
    expect(vtt).toBe(
      `WEBVTT\n\n${beat.id}\n00:00:00.000 --> 00:00:04.500\n${beat.voiceover}\n`,
    );
  });
});
