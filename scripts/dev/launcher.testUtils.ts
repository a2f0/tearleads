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
 * A temporary directory for a CLI launcher's tests: stub `bun`, `security`,
 * and `uname` to put first on PATH, so nothing is installed, unlocked, or
 * signed in to (the stubs print the commands the script would have run), and
 * a caller directory with a space in its name to run the script from.
 */
export interface LauncherSandbox {
  readonly caller: string;
  close(): void;
  /** Runs the script from the caller directory, as `uname` reports `platform`. */
  run(
    platform: string,
    args: readonly string[],
  ): { code: number; stderr: string; stdout: string[] };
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
    // run always sets UNAME_STUB.
    uname: 'echo "$UNAME_STUB"',
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    caller,
    close: () => rmSync(root, { force: true, recursive: true }),
    run: (platform, args) => {
      const { PATH = "", PWD: _inherited, ...env } = process.env;
      const result = Bun.spawnSync(["sh", script, ...args], {
        cwd: caller,
        env: { ...env, PATH: `${bin}:${PATH}`, UNAME_STUB: platform },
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

/** What every launcher runs before its command, logged in to `env`. */
export const launcherSetup = (env: string) => [
  "security unlock-keychain",
  "bun [install]",
  "bun [run] [build:runtime]",
  `bun [run] [tearleads] [login] [--env] [${env}]`,
];
