import { expect, test } from "bun:test";
import type {
  ThumbnailDraw,
  ThumbnailDrawMeasurement,
  ThumbnailDrawStage,
} from "../../../data/blobs/blobThumbnails";
import {
  createThumbnailDrawRun,
  describeThumbnailDraw,
  formatBytes,
  formatDuration,
} from "./thumbnailDrawLog";

function drawn(
  sourceType: string,
  elapsedMs: number,
): ThumbnailDrawMeasurement {
  return {
    elapsedMs,
    outcome: "drawn",
    renderMs: elapsedMs - 5,
    sourceBytes: 2_500_000,
    sourceType,
    storeMs: 5,
    thumbnailBytes: 40_000,
    thumbnailType: "image/webp",
  };
}

function failed(
  error: unknown,
  stage: ThumbnailDrawStage = "render",
): ThumbnailDrawMeasurement {
  return {
    elapsedMs: 1_400,
    error,
    outcome: "failed",
    sourceBytes: 3_300_000,
    sourceType: "application/pdf",
    stage,
  };
}

function createSink() {
  const draws: ThumbnailDraw[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  return {
    draws,
    errors,
    logs,
    sink: {
      log: (message: string) => logs.push(message),
      logError: (message: string) => errors.push(message),
      notify: (draw: ThumbnailDraw) => draws.push(draw),
    },
  };
}

test("sizes and durations read as the System Monitor shows them", () => {
  expect(
    [
      0,
      900,
      1024,
      1536,
      10_200,
      1_048_474,
      2_500_000,
      64 * 1024 * 1024,
      5 * 1024 ** 3,
    ].map(formatBytes),
  ).toEqual([
    "0 B",
    "900 B",
    "1.0 KB",
    "1.5 KB",
    // Rounded as shown before choosing the unit or its precision.
    "10 KB",
    "1.0 MB",
    "2.4 MB",
    "64 MB",
    "5.0 GB",
  ]);
  expect(
    [0.4, 210, 999.4, 999.6, 1_000, 1_449, 9_960, 12_345].map(formatDuration),
  ).toEqual([
    "0 ms",
    "210 ms",
    "999 ms",
    "1.0 s",
    "1.0 s",
    "1.4 s",
    "10 s",
    "12 s",
  ]);
});

test("each outcome's line gives the type, size, timings, and cause", () => {
  expect(describeThumbnailDraw(drawn("image/png", 210))).toBe(
    "Thumbnails: drew image/png (2.4 MB) in 210 ms: render 205 ms, store 5 ms; 39 KB of image/webp.",
  );
  const refusals: Array<[ThumbnailDrawMeasurement, string]> = [
    [
      {
        elapsedMs: 40,
        errorName: "EncodingError",
        outcome: "refused",
        reason: "undecodable",
        sourceBytes: 1_200,
        sourceType: "image/heic",
      },
      "Thumbnails: did not draw image/heic (1.2 KB) after 40 ms: the image decoder rejected it (EncodingError).",
    ],
    [
      {
        elapsedMs: 0,
        errorName: null,
        outcome: "refused",
        reason: "too-large",
        sourceBytes: 80 * 1024 * 1024,
        sourceType: "image/tiff",
      },
      "Thumbnails: did not draw image/tiff (80 MB) after 0 ms: it is over the 64 MB source limit.",
    ],
    [
      {
        elapsedMs: 12,
        errorName: null,
        outcome: "refused",
        reason: "password-pdf",
        sourceBytes: 900,
        sourceType: "application/pdf",
      },
      "Thumbnails: did not draw application/pdf (900 B) after 12 ms: the PDF is password-protected.",
    ],
  ];
  for (const [draw, line] of refusals)
    expect(describeThumbnailDraw(draw)).toBe(line);
  const canvas = new Error("No 2D canvas for a thumbnail.");
  canvas.name = "ThumbnailCanvasUnavailable";
  expect(describeThumbnailDraw(failed(canvas))).toBe(
    "Thumbnails: could not draw application/pdf (3.1 MB) while drawing it, after 1.4 s; a later pass tries again: ThumbnailCanvasUnavailable",
  );
  expect(
    describeThumbnailDraw({
      elapsedMs: 3,
      error: new DOMException("The disk is full.", "QuotaExceededError"),
      outcome: "failed",
      sourceBytes: null,
      sourceType: "image/other",
      stage: "read",
    }),
  ).toBe(
    "Thumbnails: could not draw image/other (size unknown) while reading it, after 3 ms; a later pass tries again: QuotaExceededError",
  );
});

test("a failure gives only the thrown value's name, never its text", () => {
  // pdf.js and decoders can quote the file; anything not an Error is "Error".
  for (const thrown of [
    new Error("Unknown font QuarterlyResults-Bold"),
    "QuarterlyResults-Bold",
  ]) {
    const line = describeThumbnailDraw(failed(thrown));
    expect(line.endsWith("a later pass tries again: Error")).toBe(true);
    expect(line).not.toContain("QuarterlyResults");
  }
});

test("a draw recorded after its run finished is not counted or logged", () => {
  const { draws, errors, logs, sink } = createSink();
  const run = createThumbnailDrawRun("commit", sink, () => 0);
  run.record(drawn("image/png", 10));
  run.finish();
  run.record(failed(new Error("late")));
  expect(draws).toHaveLength(1);
  expect(errors).toEqual([]);
  expect(logs).toHaveLength(1);
});

test("a run of one draw logs that draw and no summary", () => {
  const { draws, errors, logs, sink } = createSink();
  const run = createThumbnailDrawRun("commit", sink, () => 0);
  run.record(drawn("image/png", 210));
  run.finish();
  expect(draws).toEqual([{ ...drawn("image/png", 210), trigger: "commit" }]);
  expect(errors).toEqual([]);
  expect(logs).toEqual([describeThumbnailDraw(drawn("image/png", 210))]);
});

test("a long run logs its first draws, then a summary of every draw", () => {
  const { draws, errors, logs, sink } = createSink();
  let now = 1_000;
  const run = createThumbnailDrawRun("backfill", sink, () => now);
  const jpegs = [100, 300, 200, 900, 150, 120, 130];
  for (const ms of jpegs) run.record(drawn("image/jpeg", ms));
  run.record(drawn("application/pdf", 640));
  run.record(drawn("application/pdf", 1_900));
  for (let index = 0; index < 12; index += 1)
    run.record(failed(new Error("No 2D canvas for a thumbnail.")));
  now = 13_400;
  run.finish();
  run.finish();

  expect(draws).toHaveLength(21);
  expect(draws.every((draw) => draw.trigger === "backfill")).toBe(true);
  // Five drawn lines and ten failures; the summary counts the six left out.
  expect(logs).toHaveLength(6);
  expect(errors).toHaveLength(10);
  expect(logs.at(-1)).toBe(
    "Thumbnails: A backfill pass drew 9 of 21 sources in 12 s; 0 not drawn, 12 failed. image/jpeg: 7 drawn, median 150 ms, slowest 900 ms. application/pdf: 2 drawn, median 1.3 s, slowest 1.9 s. 6 of their lines were left out.",
  );
});

test("a run with no draws logs nothing", () => {
  const { draws, errors, logs, sink } = createSink();
  createThumbnailDrawRun("backfill", sink).finish();
  expect([...draws, ...errors, ...logs]).toEqual([]);
});

test("a failure to read or store gives only the error's name", () => {
  const storeError = new Error("UNIQUE constraint failed: photo-key-123");
  for (const stage of ["read", "store"] as const) {
    const line = describeThumbnailDraw(failed(storeError, stage));
    expect(line.endsWith("a later pass tries again: Error")).toBe(true);
    expect(line).not.toContain("photo-key-123");
  }
  const renamed = new Error("x");
  renamed.name = "Disk full for /Users/someone/Taxes.pdf";
  expect(
    describeThumbnailDraw(failed(renamed, "store")).endsWith(": Error"),
  ).toBe(true);
});

test("a logger that rejects loses its line, never the draw", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const draws: ThumbnailDraw[] = [];
    const reject = () => Promise.reject(new Error("logger failed"));
    const run = createThumbnailDrawRun(
      "backfill",
      { log: reject, logError: reject, notify: (draw) => draws.push(draw) },
      () => 0,
    );
    run.record(drawn("image/png", 10));
    run.record(failed(new Error("No 2D canvas for a thumbnail.")));
    run.finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(draws).toHaveLength(2);
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("refusals never use up the lines a failure would log", () => {
  const { errors, logs, sink } = createSink();
  const run = createThumbnailDrawRun("backfill", sink, () => 0);
  for (let index = 0; index < 12; index += 1)
    run.record({
      elapsedMs: 1,
      errorName: null,
      outcome: "refused",
      reason: "password-pdf",
      sourceBytes: 1,
      sourceType: "application/pdf",
    });
  run.record(failed(new Error("late failure")));
  run.finish();
  expect(errors).toHaveLength(1);
  // Ten refusals, then the summary, which counts the two left out.
  expect(logs).toHaveLength(11);
  expect(logs.at(-1)).toContain("2 of their lines were left out.");
});
