import { expect, test } from "bun:test";
import { join } from "node:path";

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
  const bundle = await bundleSource("browser.ts");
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
  const bundle = await bundleSource("server.ts");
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
