import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import viteConfig from "../vite.config";

test("Capacitor Vite config aliases @tearleads/core/wasm to the slim page WASM", () => {
  const aliases = viteConfig.resolve?.alias;
  expect(Array.isArray(aliases)).toBe(true);
  if (!Array.isArray(aliases)) return;

  const wasmAlias = aliases.find((entry) =>
    entry.find instanceof RegExp
      ? entry.find.test("@tearleads/core/wasm")
      : entry.find === "@tearleads/core/wasm",
  );
  expect(wasmAlias).toBeDefined();
  const expectedTarget = resolve(
    import.meta.dirname,
    "../../core/pkg/page/inline.js",
  );
  expect(wasmAlias?.replacement).toBe(expectedTarget);
  expect(wasmAlias?.replacement).not.toEndWith("core/pkg/inline.js");
  expect(existsSync(expectedTarget)).toBe(true);
  // Must not redirect unrelated subpath imports.
  if (wasmAlias?.find instanceof RegExp) {
    expect(wasmAlias.find.test("@tearleads/core/wasm-other")).toBe(false);
    expect(wasmAlias.find.test("@tearleads/core/wasm/other")).toBe(false);
  }
});
