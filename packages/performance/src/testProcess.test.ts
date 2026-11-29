import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  packagePreloads,
  runBunProcess,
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

/** A command that starts a long-lived child, records its pid, then `then`. */
function spawningCommand(pidFile: string, then: string): string[] {
  return [
    "-e",
    `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
     await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
     ${then}`,
  ];
}

test("a timeout kills the command and the processes it started", async () => {
  const root = await packageWith();
  const pidFile = resolve(root, "child.pid");

  const result = await runBunProcess({
    cwd: root,
    command: spawningCommand(pidFile, "await Bun.sleep(120_000);"),
    env: process.env,
    log: resolve(root, "run.log"),
    // Long enough for a busy machine to start Bun and write the pid file.
    timeoutMs: 5_000,
  });

  expect(result.timedOut).toBe(true);
  expect(result.exitCode).toBeNull();
  const childPid = await readPid(pidFile);
  expect(childPid).toBeGreaterThan(0);
  expect(await eventually(() => !isAlive(childPid))).toBe(true);
}, 20_000);

test("a command that exits leaves none of its children running", async () => {
  const root = await packageWith();
  const pidFile = resolve(root, "child.pid");

  const result = await runBunProcess({
    cwd: root,
    command: spawningCommand(pidFile, "console.log('done'); process.exit(3);"),
    env: process.env,
    log: resolve(root, "run.log"),
    timeoutMs: 30_000,
  });

  expect(result).toMatchObject({ exitCode: 3, timedOut: false });
  expect(await readFile(resolve(root, "run.log"), "utf8")).toContain("done");
  const childPid = await readPid(pidFile);
  expect(await eventually(() => !isAlive(childPid))).toBe(true);
});

test.each([
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)(
  "%s stops the runner and everything under it",
  async (signal, exitCode) => {
    const root = await packageWith();
    const pidFile = resolve(root, "child.pid");
    const command = spawningCommand(pidFile, "await Bun.sleep(120_000);");
    const runner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { runBunProcess } from ${JSON.stringify(resolve(import.meta.dir, "testProcess.ts"))};
       await runBunProcess({
         cwd: ${JSON.stringify(root)},
         command: ${JSON.stringify(command)},
         env: process.env,
         log: ${JSON.stringify(resolve(root, "run.log"))},
         timeoutMs: 120_000,
       });`,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );

    const childPid = await readPid(pidFile);
    expect(childPid).toBeGreaterThan(0);
    runner.kill(signal);

    expect(await runner.exited).toBe(exitCode);
    expect(await eventually(() => !isAlive(childPid))).toBe(true);
  },
  30_000,
);
