import { expect, test } from "bun:test";
import { join } from "node:path";
import { sanitizeBrowserSentryEvent } from "../client/browserPrivacy";
import type { SentryPrivacyConfig } from "../core/privacyCore";
import { sanitizeServerSentryEvent } from "../server/serverPrivacy";

async function bundleSource(entryFile: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dirname, entryFile)],
    external: ["@sentry/*"],
    minify: false,
    target: "browser",
  });
  expect(result.success, result.logs.map(String).join("\n")).toBe(true);
  const output = await result.outputs[0]?.text();
  if (!output) throw new Error(`Expected bundle output for ${entryFile}`);
  return output;
}

test("browser diagnostics bundle excludes API-only vocabulary and discard reports", async () => {
  const bundle = await bundleSource("../client/browser.ts");
  for (const apiOnlyToken of [
    "PG_CONNECT_TIMEOUT",
    "billing.seat-sync",
    "api-allowlist-v3",
    "api_pool_waiting",
    "PostgresConnectionError",
    "createDiscardReports",
    "client_report",
  ]) {
    expect(bundle).not.toContain(apiOnlyToken);
  }
});

test("server diagnostics bundle excludes browser activity and network-failure code", async () => {
  const bundle = await bundleSource("../server/server.ts");
  for (const clientOnlyToken of [
    "network-allowlist-v1",
    "failed-to-fetch",
    "backup-restore",
    "ApiNetworkError",
    "app.activity",
  ]) {
    expect(bundle).not.toContain(clientOnlyToken);
  }
});

test("api and redaction entry points stay free of Sentry runtime and browser code", async () => {
  for (const entry of ["../server/api/api.ts", "../server/api/redaction.ts"]) {
    const bundle = await bundleSource(entry);
    expect(bundle).not.toContain("@sentry/");
    expect(bundle).not.toContain("network-allowlist-v1");
    expect(bundle).not.toContain("app.activity");
  }
});

test("browser sanitizer fails closed when given a server runtime config", () => {
  const base: SentryPrivacyConfig = {
    dist: "staging",
    environment: "staging",
    origin: "https://app.tearleads.com",
    release: `tearleads-api@${"a".repeat(40)}`,
    scriptPath: "/chunk-test.js",
  };
  const boundaryEvent = {
    tags: { area: "explorer", diagnostic_source: "boundary" },
    exception: { values: [{ type: "Error", value: "private" }] },
  };
  expect(sanitizeBrowserSentryEvent(boundaryEvent, base)).not.toBeNull();
  expect(
    sanitizeBrowserSentryEvent(boundaryEvent, { ...base, runtime: "api" }),
  ).toBeNull();
  expect(
    sanitizeBrowserSentryEvent(boundaryEvent, {
      ...base,
      runtime: "electrobun-main",
    }),
  ).toBeNull();
});

test("server sanitizer fails closed when given a browser config without runtime", () => {
  const browserConfig: SentryPrivacyConfig = {
    dist: "staging-app",
    environment: "staging",
    origin: "https://app.tearleads.com",
    release: `tearleads-web@${"a".repeat(40)}`,
    scriptPath: "/chunk-test.js",
  };
  const requestEvent = {
    tags: { diagnostic_source: "request-error" },
    exception: { values: [{ type: "Error", value: "private" }] },
  };
  expect(sanitizeServerSentryEvent(requestEvent, browserConfig)).toBeNull();
  expect(
    sanitizeServerSentryEvent(requestEvent, {
      ...browserConfig,
      dist: "staging",
      runtime: "api",
    }),
  ).not.toBeNull();
});
