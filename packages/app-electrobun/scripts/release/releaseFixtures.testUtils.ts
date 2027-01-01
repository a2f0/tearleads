import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  windowsArtifactDigest,
  windowsReleaseNames,
} from "../windowsReleaseArtifacts";
import { r2ReleaseCredentialProbe } from "./r2Release.testUtils";

const bunLaunchVariables = [
  "BUN_OPTIONS",
  "BUN_INSPECT",
  "BUN_INSPECT_CONNECT_TO",
  "BUN_INSPECT_NOTIFY",
  "BUN_INSPECT_PRELOAD",
] as const;

export const bunLaunchLeakProbe = bunLaunchVariables
  .map(
    (name) =>
      `[ -z "\${${name}+x}" ] || echo "bun-launch ${name}" >> "$RELEASE_TEST_LOG"`,
  )
  .join("\n");

export async function writeExecutables(
  root: string,
  files: Readonly<Record<string, string | readonly string[]>>,
  appendNewline = true,
): Promise<void> {
  const write = createExecutableWriter(root, appendNewline);
  for (const [path, content] of Object.entries(files)) {
    const source = typeof content === "string" ? content : content.join("\n");
    await write(path, source);
  }
}

export function awsReleaseStub(leakProbe: string, failureRule: string): string {
  return [
    "#!/bin/sh",
    r2ReleaseCredentialProbe,
    'printf "upload %s\\n" "$*" >> "$RELEASE_TEST_LOG"',
    leakProbe,
    failureRule,
    'cp "$3" "$RELEASE_TEST_ROOT/published/$(basename "$4")"',
  ].join("\n");
}

// Every fixture Git call runs with no GIT_* variable, so none can reach the
// repository running these tests.
export function strippedGitEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
}

export function fixtureGit(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Release test",
      "-c",
      "user.email=release-test@example.invalid",
      ...args,
    ],
    {
      cwd,
      env: strippedGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

export function expectManifestMismatchRejected(result: {
  exitCode: number;
  stderr: string;
  calls: string[];
}) {
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Update manifest does not match");
  expect(result.calls.some((call) => call.startsWith("upload"))).toBe(false);
}

export function createExecutableWriter(root: string, appendNewline = true) {
  return async (path: string, source: string) => {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await Bun.write(target, appendNewline ? `${source}\n` : source);
    await chmod(target, 0o755);
  };
}

export async function copyElectrobunScripts(
  root: string,
  names: readonly string[],
): Promise<string> {
  const scripts = join(root, "packages/app-electrobun/scripts");
  for (const name of names) {
    const destination = join(scripts, name);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(import.meta.dirname, "..", name), destination);
  }
  return scripts;
}

export async function readLogLines(filePath: string): Promise<string[]> {
  return (await Bun.file(filePath).exists())
    ? (await Bun.file(filePath).text()).trim().split("\n")
    : [];
}

export async function readPublishedFiles(
  root: string,
): Promise<Record<string, string>> {
  const published: Record<string, string> = {};
  for (const file of await readdir(join(root, "published"))) {
    published[file] = await Bun.file(join(root, "published", file)).text();
  }
  return published;
}

export async function spawnAndCapture(
  command: string[],
  options: {
    cwd?: string;
    env: Record<string, string | undefined>;
    ignoreStdout?: boolean;
  },
) {
  const child = Bun.spawn(command, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env,
    stdout: options.ignoreStdout ? "ignore" : "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    options.ignoreStdout || !child.stdout
      ? Promise.resolve("")
      : new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

export async function assertNoInheritedBunLaunchVariables(
  prefix: string,
  run: (ambient: Record<string, string>) => Promise<{
    exitCode: number;
    stderr: string;
    stdout: string;
    calls: string[];
  }>,
) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    const mark = join(directory, "preloaded");
    const preload = join(directory, "preload.ts");
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "");\n`,
    );
    const result = await run({
      ...Object.fromEntries(
        bunLaunchVariables.map((name) => [name, "hostile"]),
      ),
      BUN_OPTIONS: `--preload=${preload}`,
      BUN_INSPECT_PRELOAD: preload,
    });
    expect(
      result.calls.filter((call) => call.startsWith("bun-launch")),
    ).toEqual([]);
    expect(existsSync(mark)).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Download:");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function writeWindowsReleaseBundle(options: {
  dir: string;
  tier: string;
  commit: string;
  installerContent?: string;
  archiveContent?: string;
  manifestTier?: string;
  manifestCommit?: string;
}) {
  const names = windowsReleaseNames(options.tier);
  await mkdir(options.dir, { recursive: true });
  await Bun.write(
    join(options.dir, names.installer),
    options.installerContent ?? "installer",
  );
  await Bun.write(
    join(options.dir, names.archive),
    options.archiveContent ?? "archive",
  );
  await Bun.write(
    join(options.dir, names.update),
    JSON.stringify({
      channel: names.channel,
      platform: "win",
      arch: "x64",
      identifier: "com.tearleads.app",
    }),
  );
  const sha256 = Object.fromEntries(
    await Promise.all(
      [names.installer, names.archive, names.update].map(async (name) => [
        name,
        await windowsArtifactDigest(join(options.dir, name)),
      ]),
    ),
  );
  await Bun.write(
    join(options.dir, "release.json"),
    JSON.stringify({
      tier: options.manifestTier ?? options.tier,
      commit: options.manifestCommit ?? options.commit,
      target: "win-x64",
      sha256,
    }),
  );
  return names;
}
