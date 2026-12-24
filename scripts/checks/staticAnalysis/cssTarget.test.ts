import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = `${import.meta.dir}/../../..`;

async function readCssTarget(path: string): Promise<string[]> {
  const lists = [
    ...(await Bun.file(`${root}/${path}`).text()).matchAll(
      /\bcssTarget\s*[:=]\s*(\[[^\]]*\])/g,
    ),
  ].map((match) => JSON.parse(match[1] ?? "") as string[]);
  expect(lists, path).toHaveLength(1);
  return lists[0] ?? [];
}

test("the web build, dev server, and desktop renderer compile CSS for the same browsers", async () => {
  const built = await readCssTarget("packages/app-web/scripts/buildApp.ts");
  expect(built).not.toBeEmpty();
  expect(await readCssTarget("packages/app-web/bunfig.toml")).toEqual(built);
  expect(
    await readCssTarget("packages/app-electrobun/src/rendererEnvironment.ts"),
  ).toEqual(built);
});

test("the CSS target expands syntax that its oldest browsers cannot read", async () => {
  const cssTarget = await readCssTarget("packages/app-web/scripts/buildApp.ts");
  const directory = await mkdtemp(join(tmpdir(), "css-target-"));
  try {
    const entrypoint = join(directory, "sample.css");
    await Bun.write(entrypoint, ".a { inset: 0; & .b { color: red } }");
    const { outputs } = await Bun.build({
      cssTarget,
      entrypoints: [entrypoint],
    });
    const css = await outputs[0]?.text();
    expect(css).toContain("top: 0");
    expect(css).toContain(".a .b");
    expect(css).not.toContain("inset");
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
