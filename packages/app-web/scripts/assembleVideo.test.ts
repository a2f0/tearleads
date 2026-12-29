import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildTimelineManifest, VIDEO_CUTS } from "../videos/storyboard";
import {
  assembleCut,
  buildAssemblePlan,
  parseAssembleArgs,
  parseTimelineManifest,
  resolveVideosRoot,
} from "./assembleVideo";

describe("assembleVideo", () => {
  test("resolveVideosRoot honors VIDEO_OUTPUT_DIR and defaults to <repoRoot>/.videos", () => {
    expect(resolveVideosRoot("/repo", {})).toBe("/repo/.videos");
    expect(resolveVideosRoot("/repo", { VIDEO_OUTPUT_DIR: "  " })).toBe(
      "/repo/.videos",
    );
    expect(
      resolveVideosRoot("/repo", { VIDEO_OUTPUT_DIR: ".custom-videos" }),
    ).toBe("/repo/.custom-videos");
    expect(
      resolveVideosRoot("/repo", { VIDEO_OUTPUT_DIR: "/shared/videos" }),
    ).toBe(path.resolve("/shared/videos"));
  });
  test("parseAssembleArgs parses defaults and explicit flags", () => {
    const defaults = parseAssembleArgs([], "/tmp/videos");
    expect(defaults).toEqual({
      cutId: "hero-45s",
      videosRoot: "/tmp/videos",
      dryRun: false,
      fadeMs: 400,
    });

    const parsed = parseAssembleArgs(
      [
        "--cut",
        "walkthrough-90s",
        "--videos-dir",
        "/tmp/custom",
        "--fade-ms",
        "250",
        "--dry-run",
      ],
      "/tmp/videos",
    );
    expect(parsed).toEqual({
      cutId: "walkthrough-90s",
      videosRoot: path.resolve("/tmp/custom"),
      dryRun: true,
      fadeMs: 250,
    });

    expect(() => parseAssembleArgs(["--cut", "invalid"])).toThrow(
      /Unknown cut/u,
    );
    expect(() => parseAssembleArgs(["--fade-ms", "-10"])).toThrow(
      /Invalid value for --fade-ms/u,
    );
    expect(() => parseAssembleArgs(["--unknown"])).toThrow(/Unknown argument/u);
  });

  test("buildAssemblePlan builds trimmed H.264 + soft-subtitle and poster commands", () => {
    const cut = VIDEO_CUTS["hero-45s"];
    const first = cut.beats[0];
    const poster = cut.beats.find((b) => b.id === cut.posterBeatId);
    if (!first || !poster) throw new Error("Expected hero-45s beats");
    const manifest = buildTimelineManifest(cut, 10_250, [
      { beat: first, rawStartMs: 10_250, rawEndMs: 14_750 },
      { beat: poster, rawStartMs: 15_000, rawEndMs: 20_500 },
    ]);

    const plan = buildAssemblePlan(manifest, "/tmp/videos/hero-45s", 500);
    expect(plan.outputVideoPath).toBe("/tmp/videos/hero-45s/hero-45s.mp4");
    expect(plan.outputPosterPath).toBe("/tmp/videos/hero-45s/poster.png");

    expect(plan.videoArgs).toContain("-ss");
    expect(plan.videoArgs[plan.videoArgs.indexOf("-ss") + 1]).toBe("10.250");
    expect(plan.videoArgs[plan.videoArgs.indexOf("-t") + 1]).toBe("10.250");
    expect(plan.videoArgs).toContain("mov_text");
    expect(plan.videoArgs).toContain("+faststart");
    const vf = plan.videoArgs[plan.videoArgs.indexOf("-vf") + 1] ?? "";
    expect(vf).toContain("fps=30");
    expect(vf).toContain("scale=1440:900:flags=lanczos");
    expect(vf).toContain("fade=t=in:st=0:d=0.500");
    expect(vf).toContain("fade=t=out:st=9.750:d=0.500");

    // Poster seeks to clipStartMs (10250) + poster midpoint (7500) = 17.750s.
    expect(plan.posterArgs[plan.posterArgs.indexOf("-ss") + 1]).toBe("17.750");
    expect(plan.posterArgs).toContain("-frames:v");
    expect(plan.posterArgs).toContain("-update");
  });

  test("parseTimelineManifest rejects unsupported versions and invalid fields", () => {
    const cut = VIDEO_CUTS["hero-45s"];
    const first = cut.beats[0];
    if (!first) throw new Error("Expected beat");
    const valid = buildTimelineManifest(cut, 1_000, [
      { beat: first, rawStartMs: 1_000, rawEndMs: 7_000 },
    ]);

    expect(parseTimelineManifest(valid).cutId).toBe("hero-45s");
    expect(() => parseTimelineManifest({ ...valid, schemaVersion: 2 })).toThrow(
      /schemaVersion/u,
    );
    expect(() => parseTimelineManifest({ ...valid, cutId: "unknown" })).toThrow(
      /cutId/u,
    );
    expect(() => parseTimelineManifest({ ...valid, durationMs: 0 })).toThrow(
      /durationMs/u,
    );
    expect(() =>
      parseTimelineManifest({
        ...valid,
        viewport: { ...valid.viewport, fps: Number.NaN },
      }),
    ).toThrow(/fps/u);
    expect(() => parseTimelineManifest({ ...valid, beats: [] })).toThrow(
      /beats/u,
    );
  });

  test("assembleCut supports --dry-run against a recorded timeline.json", () => {
    const root = mkdtempSync(path.join(tmpdir(), "tearleads-video-test-"));
    try {
      const cut = VIDEO_CUTS["hero-45s"];
      const first = cut.beats[0];
      if (!first) throw new Error("Expected beat");
      const manifest = buildTimelineManifest(cut, 2_000, [
        { beat: first, rawStartMs: 2_000, rawEndMs: 6_500 },
      ]);
      const cutDir = path.join(root, cut.id);
      mkdirSync(cutDir, { recursive: true });
      writeFileSync(
        path.join(cutDir, "timeline.json"),
        JSON.stringify(manifest),
        "utf8",
      );

      const plan = assembleCut({
        cutId: "hero-45s",
        videosRoot: root,
        dryRun: true,
        fadeMs: 0,
      });
      expect(plan.outputVideoPath).toBe(path.join(cutDir, "hero-45s.mp4"));
      const vf = plan.videoArgs[plan.videoArgs.indexOf("-vf") + 1] ?? "";
      expect(vf).not.toContain("fade=");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("assembleCut refuses unguarded writes into a linked shared .videos store", () => {
    const root = mkdtempSync(path.join(tmpdir(), "tearleads-video-guard-"));
    try {
      const repo = path.join(root, "repo");
      const store = path.join(root, "artifacts", "tearleads", "videos");
      const cut = VIDEO_CUTS["hero-45s"];
      const first = cut.beats[0];
      if (!first) throw new Error("Expected beat");
      const manifest = buildTimelineManifest(cut, 2_000, [
        { beat: first, rawStartMs: 2_000, rawEndMs: 6_500 },
      ]);
      mkdirSync(repo, { recursive: true });
      mkdirSync(path.join(store, cut.id), { recursive: true });
      writeFileSync(
        path.join(store, cut.id, "timeline.json"),
        JSON.stringify(manifest),
        "utf8",
      );
      const linkPath = path.join(repo, ".videos");
      symlinkSync(store, linkPath);

      expect(() =>
        assembleCut(
          { cutId: "hero-45s", videosRoot: linkPath, dryRun: true, fadeMs: 0 },
          repo,
        ),
      ).not.toThrow();

      expect(() =>
        assembleCut(
          { cutId: "hero-45s", videosRoot: linkPath, dryRun: false, fadeMs: 0 },
          repo,
        ),
      ).toThrow(/agent-tool videos capture --apply/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
