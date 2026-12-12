import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { identitySourceMap } from "../../scripts/identitySourceMap";
import { sentryAssetsPlugin } from "../../scripts/sentryAssetsPlugin";

const directory = await mkdtemp(join(tmpdir(), "sentry-runtime-map-"));
afterAll(() => rm(directory, { recursive: true, force: true }));

const dsn = `https://${"a".repeat(32)}@o1.ingest.us.sentry.io/1`;

// Two CommonJS modules shared by different dynamic chunks need Rolldown's
// interop helpers from both shared chunks, so the helpers get a chunk alone.
async function buildSplitRuntime(sourcemap: "hidden" | false) {
  const files = {
    "shared.cjs": "module.exports = { value: 1 };",
    "other.cjs": "module.exports = { value: 2 };",
    "a.js": 'import s from "./shared.cjs"; export const a = s.value;',
    "b.js":
      'import s from "./shared.cjs"; import o from "./other.cjs"; export const b = s.value + o.value;',
    "c.js": 'import o from "./other.cjs"; export const c = o.value;',
    "entry.js":
      'globalThis.load = () => [import("./a.js"), import("./b.js"), import("./c.js")];',
  };
  for (const [name, source] of Object.entries(files)) {
    await Bun.write(join(directory, name), source);
  }
  await build({
    root: directory,
    configFile: false,
    logLevel: "silent",
    plugins: [sentryAssetsPlugin({ dsn })],
    build: {
      sourcemap,
      emptyOutDir: true,
      rollupOptions: { input: join(directory, "entry.js") },
    },
  });
  return join(directory, "dist");
}

test("a chunk of only Rolldown's runtime gets a map onto itself", async () => {
  const output = await buildSplitRuntime("hidden");
  const scripts = await Array.fromAsync(
    new Bun.Glob("assets/*.js").scan(output),
  );
  const runtime = scripts.filter((path) => path.includes("rolldown-runtime"));

  expect(runtime).toHaveLength(1);
  for (const path of scripts) {
    expect(await Bun.file(join(output, `${path}.map`)).exists()).toBe(true);
  }
  const [runtimePath = ""] = runtime;
  const code = await readFile(join(output, runtimePath), "utf8");
  const map = JSON.parse(
    await readFile(join(output, `${runtimePath}.map`), "utf8"),
  );
  expect(map).toEqual(
    identitySourceMap(
      code,
      runtimePath.slice("assets/".length),
      "rolldown/runtime.js",
    ),
  );
});

test("any other chunk without a source map fails the build", async () => {
  await expect(buildSplitRuntime(false)).rejects.toThrow(
    /Native Sentry asset assets\/[^ ]+\.js has no source map/,
  );
});

test("identity mappings point every column at itself", () => {
  const map = identitySourceMap("ab\n\ncd", "out.js", "in.js");

  expect(map).toEqual({
    version: 3,
    file: "out.js",
    sources: ["in.js"],
    sourcesContent: ["ab\n\ncd"],
    names: [],
    mappings: "AAAA,CAAC;;AAED,CAAC",
  });
  // Deltas of 16 or more take a continuation digit, negative ones included.
  expect(identitySourceMap(`a${"\n".repeat(20)}b`, "", "").mappings).toBe(
    `AAAA${";".repeat(20)}AAoBA`,
  );
  expect(identitySourceMap(`${"x".repeat(21)}\ny`, "", "").mappings).toBe(
    `AAAA${",CAAC".repeat(20)};AACpB`,
  );
});
