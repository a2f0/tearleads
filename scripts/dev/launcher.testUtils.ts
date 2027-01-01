import { afterAll, beforeAll, expect, test } from "bun:test";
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

export interface ManagedLauncherSandbox {
  readonly caller: () => string;
  readonly run: LauncherSandbox["run"];
}

export function useLauncherSandbox(
  scriptName: string,
  prefix: string,
  setupFixture?: (caller: string) => void,
): ManagedLauncherSandbox {
  let sandbox: LauncherSandbox | undefined;
  beforeAll(() => {
    sandbox = createLauncherSandbox(join(import.meta.dir, scriptName), prefix);
    setupFixture?.(sandbox.caller);
  });
  afterAll(() => {
    sandbox?.close();
  });
  const requireSandbox = (): LauncherSandbox => {
    if (!sandbox) throw new Error("Launcher sandbox is not initialized.");
    return sandbox;
  };
  return {
    caller: () => requireSandbox().caller,
    run: (...args) => requireSandbox().run(...args),
  };
}

export function formatTearleadsCommand(
  subcommand: string,
  ...args: readonly string[]
): string {
  return ["bun", "run", "tearleads", subcommand, ...args]
    .map((token, index) => (index === 0 ? token : `[${token}]`))
    .join(" ");
}

export function formatExportCommand(
  subcommand: string,
  target: string,
  env: string,
  auth = "--key-stdin",
  ...options: readonly string[]
): string {
  return formatTearleadsCommand(
    subcommand,
    "--env",
    env,
    auth,
    target,
    ...options,
    "--trace",
  );
}

export function createTargetCommandFormatter(
  subcommand: string,
  defaultAuth?: string,
) {
  return (
    target: string,
    env: string,
    auth: string | undefined = defaultAuth,
    ...options: readonly string[]
  ): string =>
    formatTearleadsCommand(
      subcommand,
      target,
      "--env",
      env,
      ...(auth ? [auth] : []),
      "--trace",
      ...options,
    );
}

export function expectLauncherCommand(
  run: LauncherSandbox["run"],
  args: readonly string[],
  expectedCommand: string,
  setupLines?: readonly string[],
): void {
  const { code, stdout } = run(...args);
  expect(code).toBe(0);
  if (setupLines !== undefined) {
    expect(stdout).toEqual([...setupLines, expectedCommand]);
  } else {
    expect(stdout.at(-1)).toBe(expectedCommand);
  }
}

export interface ExportHappyPathSpec {
  readonly subcommand: string;
  readonly relativeTestTitle: string;
  readonly relativeInput: string;
  readonly relativeName: string;
  readonly absoluteTestTitle: string;
  readonly absoluteParts: readonly string[];
  readonly devInput: string;
  readonly identityInput: string;
  readonly identityValue: string;
}

export function defineExportLauncherHappyPathTests(
  sandbox: ManagedLauncherSandbox,
  spec: ExportHappyPathSpec,
): void {
  const exported = (
    target: string,
    env: string,
    auth = "--key-stdin",
    ...options: readonly string[]
  ) => formatExportCommand(spec.subcommand, target, env, auth, ...options);

  test(spec.relativeTestTitle, () => {
    expectLauncherCommand(
      sandbox.run,
      ["staging", spec.relativeInput, "--name", spec.relativeName],
      exported(
        `${sandbox.caller()}/${spec.relativeInput}`,
        "staging",
        "--key-stdin",
        `--name=${spec.relativeName}`,
      ),
      launcherSetup,
    );
  });

  test(spec.absoluteTestTitle, () => {
    const absolute = join(sandbox.caller(), ...spec.absoluteParts);
    expectLauncherCommand(
      sandbox.run,
      ["prod", absolute, "--name=-old"],
      exported(absolute, "production", "--key-stdin", "--name=-old"),
    );
    expect(sandbox.run("dev", spec.devInput).stdout).toEqual([
      ...launcherSetup,
      exported(`${sandbox.caller()}/${spec.devInput}`, "development"),
    ]);
  });

  test("uses a saved identity with --identity instead of --key-stdin", () => {
    expectLauncherCommand(
      sandbox.run,
      ["staging", spec.identityInput, "--identity", spec.identityValue],
      exported(
        `${sandbox.caller()}/${spec.identityInput}`,
        "staging",
        `--identity=${spec.identityValue}`,
      ),
    );
  });
}

export function defineInlineDashNameTest(
  run: LauncherSandbox["run"],
  target: string,
): void {
  test("passes a --name value inline, so one starting with - stays a name", () => {
    const { code, stdout } = run("staging", target, "--name", "-old");
    expect(code).toBe(0);
    expect(stdout.at(-1)).toEndWith("[--trace] [--name=-old]");
  });
}

export type LauncherRefusalCase = readonly [
  args: readonly string[],
  expectedStderr: string,
];

export function identityRefusalCases(
  prefix: readonly string[],
  options: {
    readonly includeMissingAndBlank?: boolean;
    readonly includeInlineEmpty?: boolean;
  } = {},
): readonly LauncherRefusalCase[] {
  const { includeMissingAndBlank = true, includeInlineEmpty = true } = options;
  const cases: LauncherRefusalCase[] = [];
  if (includeMissingAndBlank) {
    cases.push(
      [[...prefix, "--identity"], "--identity needs a value."],
      [[...prefix, "--identity", "   "], "--identity needs a value."],
    );
  }
  if (includeInlineEmpty) {
    cases.push([[...prefix, "--identity="], "--identity needs a value."]);
  }
  cases.push([
    [...prefix, "--identity", "a", "--identity", "b"],
    "Use --identity only once.",
  ]);
  return cases;
}

export function managedFlagRefusalCases(
  prefix: readonly string[],
  options: {
    readonly separateEnvAndApiUrl?: boolean;
    readonly inlineEnv?: boolean;
    readonly keyStdinMessage?: string;
  } = {},
): readonly LauncherRefusalCase[] {
  const {
    separateEnvAndApiUrl = true,
    inlineEnv = false,
    keyStdinMessage = "--key-stdin does not apply: it is the default unless --identity is given.",
  } = options;
  const cases: LauncherRefusalCase[] = [];
  if (separateEnvAndApiUrl) {
    cases.push([[...prefix, "--env", "prod"], "--env does not apply"]);
  }
  if (inlineEnv) {
    cases.push([[...prefix, "--env=prod"], "--env=prod does not apply"]);
  }
  if (separateEnvAndApiUrl) {
    cases.push([
      [...prefix, "--api-url", "http://127.0.0.1:1"],
      "--api-url does not apply",
    ]);
  }
  cases.push([[...prefix, "--key-stdin"], keyStdinMessage]);
  return cases;
}

export function exportSharedRefusalCases(
  prefix: readonly string[],
): readonly LauncherRefusalCase[] {
  return [
    [[...prefix, "--name"], "--name needs a value."],
    ...identityRefusalCases(prefix, { includeMissingAndBlank: false }),
    ...managedFlagRefusalCases(prefix, {
      separateEnvAndApiUrl: false,
      inlineEnv: true,
    }),
  ];
}

export function defineLauncherRefusalAndHelpTests(
  run: LauncherSandbox["run"],
  scriptName: string,
  cases: readonly LauncherRefusalCase[],
  refusalTitle = "refuses %j before building or asking for the recovery key",
): void {
  test.each(cases)(refusalTitle, (args, message) => {
    const { code, stderr, stdout } = run(...args);
    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stdout).toEqual([""]);
  });

  test("--help prints the usage", () => {
    const { code, stdout } = run("--help");
    expect(code).toBe(0);
    expect(stdout[0]).toStartWith(`Usage: scripts/dev/${scriptName}`);
  });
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
