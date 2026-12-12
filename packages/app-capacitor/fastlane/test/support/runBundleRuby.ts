import { expect } from "bun:test";
import { resolve } from "node:path";
import { requireRubyBundle } from "./requireRubyBundle";

const packageRoot = resolve(import.meta.dir, "../../..");

/**
 * Runs a Ruby script under the package's Bundler environment, expects it to
 * exit 0, and returns the JSON value it prints on its last line.
 */
export async function runBundleRubyJson(
  script: string,
  options: { args?: string[]; env?: Record<string, string | undefined> } = {},
) {
  await requireRubyBundle();
  const child = Bun.spawn(
    ["bundle", "exec", "ruby", "-e", script, ...(options.args ?? [])],
    {
      cwd: packageRoot,
      env: options.env ?? process.env,
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
}
