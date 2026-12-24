import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A temporary directory for a CLI launcher's tests: stub `bun` and `security`
 * to put first on PATH, so nothing is installed, unlocked, or signed in to
 * (the stubs print the commands the script would have run, so a Keychain
 * unlock shows up in the output), and a caller directory with a space in its
 * name to run the script from.
 */
export interface LauncherSandbox {
  readonly caller: string;
  close(): void;
  /** Runs the script from the caller directory. */
  run(...args: readonly string[]): {
    code: number | null;
    stderr: string;
    stdout: string[];
  };
}

export function createLauncherSandbox(
  script: string,
  prefix: string,
): LauncherSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const bin = join(root, "bin");
  const caller = join(root, "my files");
  mkdirSync(bin);
  mkdirSync(caller);
  const stubs = {
    bun: `printf 'bun'; for a in "$@"; do printf ' [%s]' "$a"; done; echo`,
    security: `echo "security $*"`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    caller,
    close: () => rmSync(root, { force: true, recursive: true }),
    run: (...args) => {
      const { PATH = "", PWD: _inherited, ...env } = process.env;
      const result = Bun.spawnSync(["sh", script, ...args], {
        cwd: caller,
        env: { ...env, PATH: `${bin}:${PATH}` },
        stderr: "pipe",
        stdout: "pipe",
      });
      return {
        code: result.exitCode,
        stderr: result.stderr.toString(),
        stdout: result.stdout.toString().trim().split("\n"),
      };
    },
  };
}

/**
 * Setup commands run before invoking the native Rust `tearleads` CLI. Most
 * launchers invoke `bun run tearleads` directly without installing workspace
 * JS packages or building TS runtimes; `seedFromContinuity.sh` runs
 * `bun install` first so the pinned `@a2f0/continuity` dataset is present.
 */
export const launcherSetup: readonly string[] = [];

/** Setup commands run before `seedFromContinuity.sh`. */
export const continuitySeedSetup: readonly string[] = ["bun [install]"];
