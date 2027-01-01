import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { diagnosticsBuild } from "../../scripts/diagnosticsBuild";
import { compileAndRunDeployedSentryFixture } from "../../test/helpers/diagnostics/sentryTestHarness";

test("the deployed executable initializes the real API reporter and retains private mapped frames", async () => {
  const root = resolve(import.meta.dirname, "../../../..");
  const metadata = diagnosticsBuild(root);
  const runs = await compileAndRunDeployedSentryFixture({
    buildPrefix: "api-sentry-build-",
    deployPrefix: "api-sentry-deploy-",
    environments: ["staging", "production"],
    fixtureSource: `
import { captureApiError } from ${JSON.stringify(join(import.meta.dirname, "sentry.ts"))};
import { bytesToBase64 } from ${JSON.stringify(join(root, "packages/encoding/src/base64.ts"))};
let sent;
const received = new Promise(resolve => { sent = resolve; });
globalThis.fetch = async (_url, init) => {
  console.log(String(init.body)); sent();
  return new Response(null, { status: 200 });
};
const deadline = setTimeout(() => { process.exit(2); }, 10000);
try { bytesToBase64(null); }
catch (error) {
  error.message = "SYNTHETIC_PRIVATE_DATABASE_VALUE";
  captureApiError(error, "request-error");
}
await received;
clearTimeout(deadline);
`,
    forbiddenOutputs: ["SYNTHETIC_PRIVATE_DATABASE_VALUE"],
    root,
  });

  for (const { environment, event } of runs) {
    expect(event.release).toBe(`tearleads-api@${metadata.commit}`);
    expect(event.environment).toBe(environment);
    expect(event.dist).toBe(environment);
    expect(event.tags?.diagnostic_source).toBe("request-error");
    expect(event.exception?.values[0]?.stacktrace?.frames).toContainEqual(
      expect.objectContaining({
        filename: "app:///packages/encoding/src/base64.ts",
        lineno: expect.any(Number),
        colno: expect.any(Number),
        in_app: true,
      }),
    );
  }
}, 60000);
