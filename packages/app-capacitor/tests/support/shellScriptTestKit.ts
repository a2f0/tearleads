import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "../../../..");

export function environmentValue(name: string): string | undefined {
  return process.env[name];
}

export async function writeExecutable(
  path: string,
  source: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, source.endsWith("\n") ? source : `${source}\n`);
  await chmod(path, 0o755);
}

export async function writeExecutables(
  root: string,
  files: Readonly<Record<string, string | ReadonlyArray<string>>>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const source = typeof content === "string" ? content : content.join("\n");
    await writeExecutable(resolve(root, relativePath), source);
  }
}

export async function writeLoggingShims(
  directory: string,
  commands: ReadonlyArray<string>,
  logEnvVar: string,
): Promise<void> {
  for (const command of commands) {
    await writeExecutable(
      resolve(directory, command),
      `#!/bin/sh\nprintf '${command}:%s\\n' "$*" >> "$${logEnvVar}"`,
    );
  }
}

export async function copyRepoFiles(
  destinationRoot: string,
  relativePaths: ReadonlyArray<string>,
  options?: { readonly excludeTerraformDir?: boolean },
): Promise<void> {
  for (const relativePath of relativePaths) {
    const destination = resolve(destinationRoot, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await cp(resolve(REPO_ROOT, relativePath), destination, {
      recursive: true,
      ...(options?.excludeTerraformDir
        ? { filter: (source: string) => !source.includes("/.terraform") }
        : {}),
    });
  }
}

export async function runCapturedProcess(
  cmd: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly ignoreStdout?: boolean;
    readonly stdin?: Uint8Array | "ignore";
  } = {},
): Promise<{
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}> {
  const child = Bun.spawn([...cmd], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    stderr: "pipe",
    stdout: options.ignoreStdout ? "ignore" : "pipe",
  });
  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    options.ignoreStdout
      ? Promise.resolve("")
      : new Response(child.stdout).text(),
  ]);
  return { exitCode, stderr, stdout };
}

/** Sources `script` as `$1`, then runs `command` with `args` from `$2`. */
export function runSourcedScript(
  script: string,
  command: string,
  ...args: ReadonlyArray<string>
) {
  return runCapturedProcess([
    "sh",
    "-c",
    `. "$1"; ${command}`,
    "sh",
    script,
    ...args,
  ]);
}

export async function readCallLog(
  logPath: string,
  replaceRoot?: string,
): Promise<string[]> {
  const raw = (await readFile(logPath, "utf8").catch(() => "")).trim();
  if (!raw) {
    return [];
  }
  const normalized = replaceRoot ? raw.replaceAll(replaceRoot, "ROOT") : raw;
  return normalized.split("\n").filter(Boolean);
}

export async function createRealTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(resolve(tmpdir(), prefix)));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { force: true, recursive: true });
}
