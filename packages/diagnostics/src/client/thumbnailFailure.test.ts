import { expect, test } from "bun:test";
import type { Event } from "@sentry/core";
import { sanitizeServerSentryEvent } from "../server/serverPrivacy";
import { sanitizeBrowserSentryEvent } from "./browserPrivacy";
import {
  testPrivacyConfig as config,
  sentEvents,
  withBrowserDiagnostics,
} from "./browserTransport.testFixtures";
import {
  createThumbnailFailureReporter,
  type ThumbnailFailureInput,
  type ThumbnailTags,
  thumbnailFailureTags,
} from "./thumbnailFailure";

const secret = "photo-key-3f2a9c1e";

// A failure thrown in the app's own bundle, with private text in its message.
function thrown(name = "Error", message = `no canvas for ${secret}`): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = `${name}: ${message}\n    at draw (${config.origin}${config.scriptPath}:10:20)`;
  return error;
}

function failure(
  overrides: Partial<ThumbnailFailureInput> = {},
): ThumbnailFailureInput {
  return {
    elapsedMs: 1_400,
    error: thrown(
      "ThumbnailCanvasUnavailable",
      "No 2D canvas for a thumbnail.",
    ),
    sourceBytes: 3_300_000,
    sourceType: "application/pdf",
    stage: "render",
    trigger: "backfill",
    ...overrides,
  };
}

function tagsOf(input: ThumbnailFailureInput): ThumbnailTags {
  const tags = thumbnailFailureTags(input);
  if (!tags) throw new Error("expected a reportable failure");
  return tags;
}

// What the browser client captures for a failure, plus private fields a
// careless capture could add: the boundary keeps none of them.
function reviewedEvent(input: ThumbnailFailureInput): Event {
  return {
    event_id: "b".repeat(32),
    level: "warning",
    tags: { area: "app", diagnostic_source: "thumbnail", ...tagsOf(input) },
    exception: {
      values: [
        {
          type: "ThumbnailCanvasUnavailable",
          value: secret,
          stacktrace: {
            frames: [
              {
                filename: `${config.origin}${config.scriptPath}`,
                lineno: 10,
                colno: 20,
                function: secret,
              },
              { filename: "https://cdn.example/pdf.worker.js", lineno: 3 },
            ],
          },
        },
      ],
    },
    extra: { storageKey: secret },
    user: { id: secret },
  };
}

test("a thumbnail failure event carries exactly the reviewed coarse fields", () => {
  const event = sanitizeBrowserSentryEvent(reviewedEvent(failure()), config);
  expect(event).toEqual({
    type: undefined,
    event_id: "b".repeat(32),
    timestamp: expect.any(Number),
    platform: "javascript",
    level: "warning",
    environment: "production",
    release: config.release,
    dist: "production-app",
    user: { ip_address: "0.0.0.0" },
    tags: {
      area: "app",
      diagnostic_source: "thumbnail",
      thumbnail_trigger: "backfill",
      thumbnail_stage: "render",
      thumbnail_source: "application/pdf",
      thumbnail_bytes: "lt-10mib",
      thumbnail_elapsed: "lt-3s",
      thumbnail_error: "ThumbnailCanvasUnavailable",
      thumbnail_message: "no-canvas",
      privacy: "thumbnail-allowlist-v1",
    },
    exception: {
      values: [
        {
          type: "ThumbnailError",
          value: "Thumbnail could not be drawn (render)",
          stacktrace: {
            frames: [
              {
                filename: `app://${config.scriptPath}`,
                lineno: 10,
                colno: 20,
                in_app: true,
              },
            ],
          },
          mechanism: { type: "generic", handled: true },
        },
      ],
    },
    breadcrumbs: [],
  });
  expect(JSON.stringify(event)).not.toContain(secret);
});

test("sizes, times, and unknown types, names, and text are coarsened", () => {
  expect(
    tagsOf(
      failure({
        elapsedMs: 45_000,
        error: thrown("SomeLibraryError"),
        sourceBytes: null,
        sourceType: "image/x-quarterly-results",
        stage: "read",
        trigger: "commit",
      }),
    ),
  ).toEqual({
    thumbnail_trigger: "commit",
    thumbnail_stage: "read",
    thumbnail_source: "image/other",
    thumbnail_bytes: "unknown",
    thumbnail_elapsed: "gte-30s",
    thumbnail_error: "other",
    thumbnail_message: "other",
  });
  const sizes = [1, 200_000, 2_000_000, 50_000_000, 70_000_000].map(
    (sourceBytes) => tagsOf(failure({ sourceBytes })).thumbnail_bytes,
  );
  expect(sizes).toEqual([
    "lt-100kib",
    "lt-1mib",
    "lt-10mib",
    "lt-64mib",
    "gte-64mib",
  ]);
  // A source with no type, or one that is not an image, stays `other`.
  expect(tagsOf(failure({ sourceType: "other" })).thumbnail_source).toBe(
    "other",
  );
  // A thrown value that is not an Error has no name or message to keep.
  expect(tagsOf(failure({ error: secret }))).toMatchObject({
    thumbnail_error: "other",
    thumbnail_message: "other",
  });
  // A known phrasing keeps only its label, never what follows the prefix.
  expect(
    tagsOf(
      failure({ error: thrown("Error", `Worker was destroyed ${secret}`) }),
    ).thumbnail_message,
  ).toBe("pdf-worker-destroyed");
});

test("an unknown trigger or stage is never reported", () => {
  expect(thumbnailFailureTags(failure({ stage: "upload" }))).toBeNull();
  expect(thumbnailFailureTags(failure({ trigger: secret }))).toBeNull();
});

test("the event boundary drops a thumbnail event whose tags leave the vocabulary", () => {
  for (const [name, value] of [
    ["thumbnail_source", "image/x-quarterly-results"],
    ["thumbnail_error", secret],
    ["thumbnail_message", secret],
    ["thumbnail_bytes", "3300000"],
    ["thumbnail_stage", "upload"],
  ] as const) {
    const event = reviewedEvent(failure());
    event.tags = { ...event.tags, [name]: value };
    expect(sanitizeBrowserSentryEvent(event, config)).toBeNull();
  }
  const missing = reviewedEvent(failure());
  missing.tags = Object.fromEntries(
    Object.entries(missing.tags ?? {}).filter(
      ([name]) => name !== "thumbnail_elapsed",
    ),
  );
  expect(sanitizeBrowserSentryEvent(missing, config)).toBeNull();
});

test("server runtimes never admit thumbnail events", () => {
  expect(
    sanitizeServerSentryEvent(reviewedEvent(failure()), {
      ...config,
      dist: "production",
      runtime: "api",
      serverSourceRoot: "/srv",
    }),
  ).toBeNull();
});

test("one event per kind of failure per page load", () => {
  const events: string[] = [];
  const report = createThumbnailFailureReporter({
    captureEvent: (tags) =>
      events.push(`${tags.thumbnail_stage}:${tags.thumbnail_error}`),
  });
  for (let index = 0; index < 50; index += 1)
    report(failure({ sourceBytes: index * 100_000 }));
  // Another image type is the same kind; a PDF, or another stage, is not.
  report(failure({ sourceType: "image/png" }));
  report(failure({ sourceType: "image/jpeg" }));
  report(failure({ stage: "store", error: thrown("QuotaExceededError") }));
  report(failure({ stage: "upload" }));
  expect(events).toEqual([
    "render:ThumbnailCanvasUnavailable",
    "render:ThumbnailCanvasUnavailable",
    "store:QuotaExceededError",
  ]);
});

test("the browser client sends thumbnail events only with consent", async () => {
  let consented = false;
  await withBrowserDiagnostics(
    async (diagnostics, bodies) => {
      diagnostics.reportThumbnailFailure?.(failure());
      await diagnostics.flush();
      expect(bodies).toEqual([]);

      consented = true;
      // A real Error whose message holds the secret takes Sentry's own
      // exception path; the boundary keeps none of its text.
      for (let index = 0; index < 5; index += 1)
        diagnostics.reportThumbnailFailure?.(failure({ error: thrown() }));
      diagnostics.reportThumbnailFailure?.(
        failure({ error: secret, stage: "store" }),
      );
      await diagnostics.dispose();

      expect(
        sentEvents(bodies).map((event) => [
          event.exception.values[0].type,
          event.exception.values[0].value,
          Boolean(event.exception.values[0].stacktrace),
        ]),
      ).toEqual([
        // The first keeps its frame in the app's bundle; the second had none.
        ["ThumbnailError", "Thumbnail could not be drawn (render)", true],
        ["ThumbnailError", "Thumbnail could not be drawn (store)", false],
      ]);
      expect(bodies.join("\n")).not.toContain(secret);
    },
    { consented: () => consented },
  );
});

test("an error thrown outside the app's bundle is sent without a stack", async () => {
  // As when pdf.js's worker or the browser's decoder throws.
  const foreign = new Error(`Worker was destroyed ${secret}`);
  foreign.stack = `Error: ${foreign.message}\n    at terminate (https://cdn.example/pdf.worker.mjs:4:2)`;
  await withBrowserDiagnostics(async (diagnostics, bodies) => {
    diagnostics.reportThumbnailFailure?.(failure({ error: foreign }));
    await diagnostics.dispose();

    const [event] = sentEvents(bodies);
    expect(sentEvents(bodies)).toHaveLength(1);
    expect(event.exception.values[0].type).toBe("ThumbnailError");
    expect(event.exception.values[0].stacktrace).toBeUndefined();
    expect(event.tags.thumbnail_message).toBe("pdf-worker-destroyed");
    expect(bodies.join("\n")).not.toContain(secret);
    expect(bodies.join("\n")).not.toContain("cdn.example");
  });
});
