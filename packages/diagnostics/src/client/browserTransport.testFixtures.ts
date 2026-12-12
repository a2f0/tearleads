import { spyOn } from "bun:test";
import type { SentryPrivacyConfig } from "../combined/privacy";
import { createBrowserDiagnostics, type WebDiagnostics } from "./browser";

/** A production web config whose one admitted script is `/chunk-abc123.js`. */
export const testPrivacyConfig: SentryPrivacyConfig = {
  origin: "https://app.tearleads.com",
  scriptPath: "/chunk-abc123.js",
  environment: "production",
  release: `tearleads-web@${"a".repeat(40)}`,
  dist: "production-app",
};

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
