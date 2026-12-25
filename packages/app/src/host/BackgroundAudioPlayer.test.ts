import { describe, expect, test } from "bun:test";
import { formatAudioPlaybackTime } from "./BackgroundAudioPlayer";

describe("formatAudioPlaybackTime", () => {
  test("formats seconds, minutes, hours, and non-finite inputs cleanly", () => {
    expect(formatAudioPlaybackTime(0)).toBe("0:00");
    expect(formatAudioPlaybackTime(-5)).toBe("0:00");
    expect(formatAudioPlaybackTime(Number.NaN)).toBe("0:00");
    expect(formatAudioPlaybackTime(Number.POSITIVE_INFINITY)).toBe("0:00");
    expect(formatAudioPlaybackTime(9.8)).toBe("0:09");
    expect(formatAudioPlaybackTime(65)).toBe("1:05");
    expect(formatAudioPlaybackTime(3661)).toBe("1:01:01");
  });
});
