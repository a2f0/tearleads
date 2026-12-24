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

async function withSample(
  run: (directory: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const directory = await mkdtemp(join(tmpdir(), "css-target-"));
  try {
    await Bun.write(
      join(directory, "sample.css"),
      ".a { inset: 0; & .b { color: red } }",
    );
    return await run(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function expectExpanded(css: string | undefined): void {
  expect(css).toMatch(/top:\s*0/);
  expect(css).toContain(".a .b");
  expect(css).not.toContain("inset");
}

test("the CSS target expands syntax that its oldest browsers cannot read", async () => {
  const cssTarget = await readCssTarget("packages/app-web/scripts/buildApp.ts");
  const css = await withSample(async (directory) => {
    const { outputs } = await Bun.build({
      cssTarget,
      entrypoints: [join(directory, "sample.css")],
    });
    return outputs[0]?.text();
  });
  expectExpanded(css);
});

// Bun reads bunfig.toml from the working directory and ignores keys it does
// not know, so only a running server shows that the setting applies.
test("the web dev server applies its CSS target", async () => {
  const css = await withSample(async (directory) => {
    await Bun.write(
      join(directory, "index.html"),
      '<!doctype html><link rel="stylesheet" href="./sample.css">',
    );
    await Bun.write(
      join(directory, "serve.ts"),
      `import page from "./index.html";
const server = Bun.serve({ port: 0, routes: { "/": page } });
const html = await (await fetch(server.url)).text();
const href = /href="([^"]+\\.css[^"]*)"/.exec(html)?.[1] ?? "";
await Bun.write(process.argv[2], await fetch(new URL(href, server.url)));
await server.stop(true);
`,
    );
    const output = join(directory, "served.css");
    const child = Bun.spawnSync({
      cmd: [process.execPath, join(directory, "serve.ts"), output],
      cwd: `${root}/packages/app-web`,
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return Bun.file(output).text();
  });
  expectExpanded(css);
});
