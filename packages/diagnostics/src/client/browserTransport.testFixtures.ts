import { expect, spyOn } from "bun:test";
import type { Event } from "@sentry/core";
import type { SentryPrivacyConfig } from "../core/privacyCore";
import { sanitizeServerSentryEvent } from "../server/serverPrivacy";
import { createBrowserDiagnostics, type WebDiagnostics } from "./browser";
import { sanitizeBrowserSentryEvent } from "./browserPrivacy";

/** A production web config whose one admitted script is `/chunk-abc123.js`. */
export const testPrivacyConfig: SentryPrivacyConfig = {
  origin: "https://app.tearleads.com",
  scriptPath: "/chunk-abc123.js",
  environment: "production",
  release: `tearleads-web@${"a".repeat(40)}`,
  dist: "production-app",
};

export const TEST_EVENT_ID = "b".repeat(32);

/** What the boundary gives every reviewed event of `testPrivacyConfig`. */
export const sentEventFields = {
  type: undefined,
  event_id: TEST_EVENT_ID,
  timestamp: expect.any(Number),
  platform: "javascript",
  level: "warning" as const,
  environment: "production",
  release: testPrivacyConfig.release,
  dist: "production-app",
  user: { ip_address: "0.0.0.0" },
};

/** The boundary drops `event` with any one of the tags changed, or without one. */
export function expectDroppedWithTags(
  event: Event,
  changed: ReadonlyArray<readonly [name: string, value: string]>,
  missing: string,
  config: SentryPrivacyConfig,
): void {
  const { [missing]: removed, ...others } = event.tags ?? {};
  expect(removed).toBeString();
  for (const tags of [
    others,
    ...changed.map(([name, value]) => ({ ...event.tags, [name]: value })),
  ]) {
    expect(sanitizeBrowserSentryEvent({ ...event, tags }, config)).toBeNull();
  }
}

/** A server never sends `event`, which only a browser reports. */
export function expectRefusedByServer(
  event: Event,
  config: SentryPrivacyConfig,
): void {
  expect(
    sanitizeServerSentryEvent(event, {
      ...config,
      dist: "production",
      runtime: "api",
      serverSourceRoot: "/srv",
    }),
  ).toBeNull();
}

/** The event in each envelope a client sent. */
export function sentEvents(bodies: ReadonlyArray<string>) {
  return bodies.map((body) => JSON.parse(body.split("\n")[2] ?? "{}"));
}

/**
 * Runs `use` against a browser client whose every Sentry request is captured
 * into `bodies` instead of sent, then restores `fetch` and `window`. The
 * client reports while `consented()` holds.
 */
export async function withBrowserDiagnostics(
  use: (diagnostics: WebDiagnostics, bodies: string[]) => Promise<void>,
  options: {
    readonly config?: SentryPrivacyConfig;
    readonly consented?: () => boolean;
  } = {},
): Promise<void> {
  const bodies: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        bodies.push(String(args[1]?.body));
        return new Response(null, { status: 200 });
      },
      { preconnect: () => {} },
    ),
  );
  const hadWindow = Object.hasOwn(globalThis, "window");
  const previousWindow = globalThis.window;
  globalThis.window = Object.assign(Object.create(null), {
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  try {
    const diagnostics = createBrowserDiagnostics(
      {
        ...(options.config ?? testPrivacyConfig),
        dsn: `https://${"c".repeat(32)}@o1.ingest.us.sentry.io/1`,
      },
      {
        enabled: options.consented ?? (() => true),
        subscribe: () => () => {},
      },
    );
    await use(diagnostics, bodies);
  } finally {
    fetchSpy.mockRestore();
    if (hadWindow) globalThis.window = previousWindow;
    else Reflect.deleteProperty(globalThis, "window");
  }
}
