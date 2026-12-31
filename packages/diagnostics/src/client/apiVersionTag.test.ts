import { expect, test } from "bun:test";
import type { SentryPrivacyConfig } from "../core/privacyCore";
import { sanitizeBrowserSentryEvent } from "./browserPrivacy";
import { withBrowserDiagnostics } from "./browserTransport.testFixtures";

const config: SentryPrivacyConfig = {
  origin: "https://app.tearleads.com",
  scriptPath: "/chunk-test.js",
  environment: "production",
  release: `tearleads-web@${"a".repeat(40)}`,
  dist: "production-app",
};

function boundaryEvent(apiVersion: string | number) {
  return {
    tags: { diagnostic_source: "boundary", api_version: apiVersion },
    exception: { values: [{ type: "Error", value: "private" }] },
  };
}

test("client reports keep a well-formed API build and drop anything else", () => {
  const safe = sanitizeBrowserSentryEvent(boundaryEvent("2461"), config);
  expect(safe?.tags).toEqual({
    area: "app",
    diagnostic_source: "boundary",
    api_version: "2461",
    privacy: "allowlist-v2",
  });
  expect(sanitizeBrowserSentryEvent(safe ?? {}, config)).toEqual(safe);

  for (const forged of ["0", "02461", "2461 ", "v2461", "1".repeat(17), 2461]) {
    expect(
      sanitizeBrowserSentryEvent(boundaryEvent(forged), config)?.tags,
    ).not.toHaveProperty("api_version");
  }
});

test("browser diagnostics tag later reports with the API build", async () => {
  await withBrowserDiagnostics(async (diagnostics, bodies) => {
    diagnostics.setApiVersion?.(2461);
    diagnostics.captureError("not an Error", {
      area: "app",
      source: "boundary",
    });
    await diagnostics.dispose();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('"api_version":"2461"');
  });
});
