import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  packagePreloads,
  runBunProcess,
  runBunProcessGroup,
  testFileArgument,
} from "./testProcess";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function packageWith(bunfig?: string): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "test-process-"));
  directories.push(root);
  if (bunfig !== undefined)
    await writeFile(resolve(root, "bunfig.toml"), bunfig);
  return root;
}

test("reads a package's test preloads in either bunfig form", async () => {
  expect(
    await packagePreloads(
      await packageWith('[test]\npreload = ["./a.ts", "./b.ts"]\n'),
    ),
  ).toEqual(["./a.ts", "./b.ts"]);
  expect(
    await packagePreloads(await packageWith('[test]\npreload = "./a.ts"\n')),
  ).toEqual(["./a.ts"]);
  expect(await packagePreloads(await packageWith("[install]\n"))).toEqual([]);
  expect(await packagePreloads(await packageWith())).toEqual([]);
  await expect(
    packagePreloads(await packageWith("[test]\npreload = [1]\n")),
  ).rejects.toThrow(/preload/);
});

test("a bunfig.toml that cannot be read stops the run", async () => {
  const root = await packageWith();
  await mkdir(resolve(root, "bunfig.toml"));
  await expect(packagePreloads(root)).rejects.toThrow(/EISDIR/);
});

test("the repository's own packages name their preloads", async () => {
  const packages = resolve(import.meta.dir, "../..");
  expect(await packagePreloads(resolve(packages, "api"))).toEqual([
    "./test/preload.ts",
  ]);
  expect(await packagePreloads(resolve(packages, "app"))).toEqual([
    "./happydom.ts",
  ]);
});

test("makes a test file a path so Bun does not read it as a filter", () => {
  expect(testFileArgument("src/a.test.ts")).toBe("./src/a.test.ts");
  expect(testFileArgument("./src/a.test.ts")).toBe("./src/a.test.ts");
  expect(testFileArgument("/abs/a.test.ts")).toBe("/abs/a.test.ts");
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(check: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

async function readPid(pidFile: string): Promise<number> {
  let text = "";
  await eventually(() => {
    try {
      text = readFileSync(pidFile, "utf8");
    } catch {
      text = "";
    }
    return text !== "";
  });
  return Number(text);
}

const runnerModule = JSON.stringify(resolve(import.meta.dir, "testProcess.ts"));

/**
 * A suite as the sweep runs one: a script that starts a test process
 * through `runBunProcess`, which in turn starts a long-lived child (the API
 * a test boots) and records its pid in `pidFile`, then does `then`.
 */
async function nestedSuite(
  root: string,
  pidFile: string,
  then: string,
): Promise<string> {
  const script = resolve(root, "suite.ts");
  const innermost = `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
    ${then}`;
  await writeFile(
    script,
    `import { runBunProcess } from ${runnerModule};
     const result = await runBunProcess({
       cwd: ${JSON.stringify(root)},
       command: ["-e", ${JSON.stringify(innermost)}],
       env: process.env,
       log: ${JSON.stringify(resolve(root, "test.log"))},
       timeoutMs: 120_000,
     });
     process.exit(result.exitCode ?? 1);`,
  );
  return script;
}

test("a timeout kills a suite, its test process, and what the test started", async () => {
  const root = await packageWith();
  const pidFile = resolve(root, "child.pid");

  const result = await runBunProcessGroup({
    cwd: root,
    command: [await nestedSuite(root, pidFile, "await Bun.sleep(120_000);")],
    env: process.env,
    log: resolve(root, "run.log"),
    // Long enough for a loaded runner to start two Bun processes and
    // write the pid file before the kill this test is about.
    timeoutMs: 20_000,
  });

  expect(result.timedOut).toBe(true);
  expect(result.exitCode).toBeNull();
  const childPid = await readPid(pidFile);
  expect(childPid).toBeGreaterThan(0);
  expect(await eventually(() => !isAlive(childPid))).toBe(true);
}, 60_000);

test("a suite that exits leaves nothing it started running", async () => {
  const root = await packageWith();
  const pidFile = resolve(root, "child.pid");

  const result = await runBunProcessGroup({
    cwd: root,
    command: [await nestedSuite(root, pidFile, "process.exit(3);")],
    env: process.env,
    log: resolve(root, "run.log"),
    timeoutMs: 60_000,
  });

  expect(result).toMatchObject({ exitCode: 3, timedOut: false });
  const childPid = await readPid(pidFile);
  expect(await eventually(() => !isAlive(childPid))).toBe(true);
}, 30_000);

test("a run in the caller's group kills only its own command on a timeout", async () => {
  const root = await packageWith();
  const result = await runBunProcess({
    cwd: root,
    command: ["-e", "await Bun.sleep(120_000);"],
    env: process.env,
    log: resolve(root, "run.log"),
    timeoutMs: 500,
  });
  expect(result).toMatchObject({ exitCode: null, timedOut: true });
});

test.each([
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)(
  "%s stops the sweep's runner and everything under it",
  async (signal, exitCode) => {
    const root = await packageWith();
    const pidFile = resolve(root, "child.pid");
    const suite = await nestedSuite(root, pidFile, "await Bun.sleep(120_000);");
    const runner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { runBunProcessGroup } from ${runnerModule};
       await runBunProcessGroup({
         cwd: ${JSON.stringify(root)},
         command: [${JSON.stringify(suite)}],
         env: process.env,
         log: ${JSON.stringify(resolve(root, "run.log"))},
         timeoutMs: 120_000,
       });`,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );

    let childPid = 0;
    try {
      childPid = await readPid(pidFile);
      expect(childPid).toBeGreaterThan(0);
      runner.kill(signal);

      expect(await runner.exited).toBe(exitCode);
      expect(await eventually(() => !isAlive(childPid))).toBe(true);
    } finally {
      // A failed assertion must not leave the runner or its child asleep.
      runner.kill("SIGKILL");
      if (childPid > 0 && isAlive(childPid)) process.kill(childPid, "SIGKILL");
    }
  },
  60_000,
);
