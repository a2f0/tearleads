import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTypeScript } from "../lib/typescriptApi";
import { createSourceTextCheck } from "./checkFactories";

test("text checks skip comments and read past a stray #", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "tearleads-source-text-"));
  try {
    const file = join(fixture, "source.ts");
    await Bun.write(
      file,
      "const issue = /#(\\d+)/; // forbidden\nconst forbidden = 1;\n",
    );
    const check = createSourceTextCheck({
      entryPoints: [fixture],
      message: "forbidden",
      name: "fixture",
      pattern: /forbidden/,
    });
    const result = await withTypeScript((api) => check.run(api));
    expect(result?.output.split("\n").slice(1)).toEqual([
      `  ${file}:2: const forbidden = 1;`,
    ]);
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});
