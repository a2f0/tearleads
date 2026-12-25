import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("api-client tree-shaking", () => {
  test("bundling @tearleads/api-client drops all WASM clients and @tearleads/core/wasm", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-apiclient-treeshake-"));
    try {
      const entryPath = join(dir, "entry.ts");
      await Bun.write(
        entryPath,
        `import { ApiClient } from "${join(import.meta.dir, "index.ts")}";\nexport const client = new ApiClient("https://api.example.com");\n`,
      );
      const result = await Bun.build({
        entrypoints: [entryPath],
        external: ["@tearleads/core/wasm"],
        minify: false,
        target: "browser",
      });
      if (!result.success) {
        throw new AggregateError(result.logs, "Failed to bundle api-client");
      }
      const output = result.outputs[0];
      if (!output) {
        throw new Error("Expected bundled output");
      }
      const bundled = await output.text();
      expect(bundled).not.toContain("@tearleads/core/wasm");
      expect(bundled).not.toContain("tearleads_wasm");
      expect(bundled).not.toContain("defaultCoreTransport");
      expect(bundled).not.toContain("createCanonicalServiceClient");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
