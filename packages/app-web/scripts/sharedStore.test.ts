import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSharedCaptureRecorded } from "../screenshots/sharedStore";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const STARTED_AT = "2026-10-30T12:00:00.000Z";
const HOLDER = 4242;
// The capturing process's ancestry: the screenshots run under the holder.
const underHolder = () => [process.pid, 4300, HOLDER, 1];

interface Clone {
  repo: string;
  store: string;
  project: string;
}

interface StoreFixtureSpec {
  readonly subdir: "screenshots" | "videos";
  readonly link: ".screenshots" | ".videos";
  readonly lock: ".capture.lock" | ".videos.capture.lock";
  readonly configFile:
    | "playwright.screenshots.config.ts"
    | "playwright.videos.config.ts";
  readonly copyFiles: readonly string[];
  readonly refusalText: string;
}

const SCREENSHOT_SPEC: StoreFixtureSpec = {
  subdir: "screenshots",
  link: ".screenshots",
  lock: ".capture.lock",
  configFile: "playwright.screenshots.config.ts",
  copyFiles: ["playwright.screenshots.config.ts", "screenshots/sharedStore.ts"],
  refusalText: "capture through `agent-tool screenshots capture --apply`",
};

const VIDEO_SPEC: StoreFixtureSpec = {
  subdir: "videos",
  link: ".videos",
  lock: ".videos.capture.lock",
  configFile: "playwright.videos.config.ts",
  copyFiles: [
    "playwright.videos.config.ts",
    "screenshots/sharedStore.ts",
    "videos/sharedStore.ts",
  ],
  refusalText: "capture through `agent-tool videos capture --apply`",
};

// A clone whose link points to `<artifacts>/tearleads/<subdir>`.
function linkedClone(spec: StoreFixtureSpec = SCREENSHOT_SPEC): Clone {
  const root = mkdtempSync(join(tmpdir(), "shared-store-"));
  roots.push(root);
  const repo = join(root, "repo");
  const project = join(root, "artifacts", "tearleads");
  const store = join(project, spec.subdir);
  mkdirSync(repo);
  mkdirSync(store, { recursive: true });
  symlinkSync(store, join(repo, spec.link));
  return { repo, store, project };
}

function writeCapture(
  { repo, store, project }: Clone,
  overrides: {
    status?: string;
    lock?: Record<string, unknown> | null;
    record?: Record<string, unknown>;
  } = {},
  spec: StoreFixtureSpec = SCREENSHOT_SPEC,
): void {
  const owner = { host: hostname(), checkout: repo, startedAt: STARTED_AT };
  rmSync(join(project, spec.lock), { force: true });
  if (overrides.lock !== null) {
    writeFileSync(
      join(project, spec.lock),
      JSON.stringify({ pid: HOLDER, ...owner, ...overrides.lock }),
    );
  }
  writeFileSync(
    join(store, "capture.json"),
    JSON.stringify({
      status: overrides.status ?? "running",
      ...owner,
      ...overrides.record,
    }),
  );
}

function playwrightConfigClone(spec: StoreFixtureSpec) {
  const clone = linkedClone(spec);
  const appWeb = join(clone.repo, "packages/app-web");
  mkdirSync(join(appWeb, "probe"), { recursive: true });
  writeFileSync(join(appWeb, "package.json"), '{"type":"module"}');
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(appWeb, "node_modules"),
  );
  for (const file of spec.copyFiles) {
    mkdirSync(join(appWeb, file, ".."), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), join(appWeb, file));
  }
  return { ...clone, appWeb };
}

function assertPlaywrightGuard(spec: StoreFixtureSpec): void {
  const clone = playwrightConfigClone(spec);
  const inspect = spawnSync(
    process.execPath,
    ["-e", `await import("./${spec.configFile}")`],
    { cwd: clone.appWeb, encoding: "utf8" },
  );
  expect(inspect.stderr).toBe("");
  expect(inspect.status).toBe(0);

  const configImport = `./${spec.configFile.replace(/\.ts$/u, "")}`;
  writeFileSync(
    join(clone.appWeb, "probe.config.ts"),
    `import config from "${configImport}";
export default { ...config, testDir: "./probe", projects: undefined, webServer: undefined };`,
  );
  writeFileSync(
    join(clone.appWeb, "probe/capture.spec.ts"),
    `import { test } from "@playwright/test";
import { writeFileSync } from "node:fs";
test("capture", () => writeFileSync("capture-ran", "yes"));`,
  );
  const run = () =>
    spawnSync(
      "node",
      [
        fileURLToPath(
          new URL("../node_modules/@playwright/test/cli.js", import.meta.url),
        ),
        "test",
        "--config=probe.config.ts",
      ],
      { cwd: clone.appWeb, encoding: "utf8" },
    );
  const refused = run();
  expect(refused.status).not.toBe(0);
  expect(refused.stdout + refused.stderr).toContain(spec.refusalText);
  expect(existsSync(join(clone.appWeb, "capture-ran"))).toBe(false);
  writeCapture(clone, { lock: { pid: process.pid } }, spec);
  const admitted = run();
  expect(admitted.stdout + admitted.stderr).not.toContain(spec.refusalText);
  expect(admitted.status, admitted.stdout + admitted.stderr).toBe(0);
  expect(existsSync(join(clone.appWeb, "capture-ran"))).toBe(true);
}

test("Playwright checks the screenshot capture lock before executing any capture test", () => {
  assertPlaywrightGuard(SCREENSHOT_SPEC);
}, 30_000);

test("Playwright checks the video capture lock before executing any capture test", () => {
  assertPlaywrightGuard(VIDEO_SPEC);
}, 30_000);

const refusal = SCREENSHOT_SPEC.refusalText;

test("an unlinked clone captures directly", () => {
  const root = mkdtempSync(join(tmpdir(), "shared-store-"));
  roots.push(root);
  expect(() => assertSharedCaptureRecorded(root)).not.toThrow();
  mkdirSync(join(root, ".screenshots"));
  expect(() => assertSharedCaptureRecorded(root)).not.toThrow();
});

test("a linked clone captures under its own locked, running capture", () => {
  const clone = linkedClone();
  writeCapture(clone);
  expect(() =>
    assertSharedCaptureRecorded(clone.repo, underHolder),
  ).not.toThrow();
});

test("a linked clone refuses a capture without a running record", () => {
  const clone = linkedClone();
  expect(() => assertSharedCaptureRecorded(clone.repo, underHolder)).toThrow(
    refusal,
  );
  for (const status of ["complete", "failed"]) {
    writeCapture(clone, { status });
    expect(
      () => assertSharedCaptureRecorded(clone.repo, underHolder),
      status,
    ).toThrow(refusal);
  }
});

test("a run that the lock holder did not start is refused", () => {
  const clone = linkedClone();
  writeCapture(clone);
  // Same checkout and host, but outside the holder's process tree.
  expect(() =>
    assertSharedCaptureRecorded(clone.repo, () => [process.pid, 4300, 1]),
  ).toThrow(refusal);
});

test("the real process chain is not under an unrelated lock holder", () => {
  const clone = linkedClone();
  writeCapture(clone);
  expect(() => assertSharedCaptureRecorded(clone.repo)).toThrow(refusal);
  writeCapture(clone, { lock: { pid: process.pid } });
  expect(() => assertSharedCaptureRecorded(clone.repo)).not.toThrow();
});

test("a stale running record without its lock is refused", () => {
  const clone = linkedClone();
  writeCapture(clone, { lock: null });
  expect(() => assertSharedCaptureRecorded(clone.repo, underHolder)).toThrow(
    refusal,
  );
  // A lock newer than the record means the record is left from another run.
  writeCapture(clone, { lock: { startedAt: "2026-10-30T13:00:00.000Z" } });
  expect(() => assertSharedCaptureRecorded(clone.repo, underHolder)).toThrow(
    refusal,
  );
});

test("another clone's or host's capture does not admit a direct one", () => {
  const clone = linkedClone();
  const other = join(clone.project, "..", "..", "other");
  mkdirSync(other);
  for (const owner of [
    { checkout: other },
    { checkout: join(other, "gone") },
    { host: `${hostname()}-elsewhere` },
  ]) {
    writeCapture(clone, { lock: owner, record: owner });
    expect(
      () => assertSharedCaptureRecorded(clone.repo, underHolder),
      JSON.stringify(owner),
    ).toThrow(refusal);
    // A lock held for another clone does not cover this clone's record.
    writeCapture(clone, { lock: owner });
    expect(
      () => assertSharedCaptureRecorded(clone.repo, underHolder),
      `lock ${JSON.stringify(owner)}`,
    ).toThrow(refusal);
  }
});

function assertPinnedAgentToolStoreCapture(options: {
  readonly command: "screenshots" | "videos";
  readonly link: string;
  readonly outputEnv: string;
  readonly guardPath: string;
  readonly refusalText: string;
  readonly copyFiles: readonly string[];
}): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shared-store-")));
  roots.push(root);
  const repo = join(root, "repo");
  for (const file of options.copyFiles) {
    mkdirSync(join(repo, file, ".."), { recursive: true });
    copyFileSync(
      new URL(`../../../${file}`, import.meta.url),
      join(repo, file),
    );
  }
  writeFileSync(join(repo, ".gitignore"), `${options.link}\nnode_modules\n`);
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({
      private: true,
      scripts: {
        [options.command]: `bun ${options.guardPath} && echo ran > "$${options.outputEnv}/ran"`,
      },
    }),
  );
  // A closed environment: neither the developer's Git configuration nor an
  // inherited GIT_DIR reaches the fixture, its capture, or the CLI.
  const home = join(root, "home");
  mkdirSync(home);
  const { PATH } = process.env;
  const env = {
    PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    MATRIX_ARTIFACTS_DIR: join(root, "artifacts"),
    MATRIX_ARTIFACTS_NO_GH: "1",
  };
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repo, encoding: "utf8", env },
    );
    expect(result.status, result.stderr).toBe(0);
  };
  git("init", "--quiet");
  git("remote", "add", "origin", "git@github.com:a2f0/app.git");
  git("add", "--all");
  git("commit", "--quiet", "--message", "fixture");
  const cli = join(repo, "node_modules/.bin/agent-tool");
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  symlinkSync(
    realpathSync(
      fileURLToPath(
        new URL("../../../node_modules/.bin/agent-tool", import.meta.url),
      ),
    ),
    cli,
  );

  const capture = spawnSync(
    cli,
    [options.command, "capture", "--apply", "--json"],
    { cwd: repo, encoding: "utf8", env },
  );
  expect(capture.status, capture.stderr).toBe(0);
  expect(JSON.parse(capture.stdout).record.status).toBe("complete");
  expect(readFileSync(join(repo, options.link, "ran"), "utf8")).toBe("ran\n");

  const direct = spawnSync(process.execPath, ["run", options.command], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  expect(direct.status).not.toBe(0);
  expect(direct.stderr).toContain(options.refusalText);
}

// The guard reads the lock and record that the pinned agent-tool writes, so a
// pin whose capture they no longer admit would refuse every shared capture.
test("a capture through the pinned agent-tool is admitted, and a direct run is refused", () => {
  assertPinnedAgentToolStoreCapture({
    command: "screenshots",
    link: ".screenshots",
    outputEnv: "SCREENSHOT_OUTPUT_DIR",
    guardPath: "packages/app-web/screenshots/sharedStore.ts",
    refusalText: refusal,
    copyFiles: ["packages/app-web/screenshots/sharedStore.ts"],
  });
}, 30_000);

const videoRefusal = "capture through `agent-tool videos capture --apply`";

test("a video capture through the pinned agent-tool is admitted, and a direct run is refused", () => {
  assertPinnedAgentToolStoreCapture({
    command: "videos",
    link: ".videos",
    outputEnv: "VIDEO_OUTPUT_DIR",
    guardPath: "packages/app-web/videos/sharedStore.ts",
    refusalText: videoRefusal,
    copyFiles: [
      "packages/app-web/screenshots/sharedStore.ts",
      "packages/app-web/videos/sharedStore.ts",
    ],
  });
}, 30_000);
