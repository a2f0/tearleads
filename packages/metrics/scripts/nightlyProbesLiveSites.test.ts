import { describe, expect, test } from "bun:test";
import { runSubprocess } from "./nightlyProbesLiveSites";

describe("runSubprocess", () => {
  test("returns stdout and exit code for fast commands", async () => {
    const res = await runSubprocess(
      [process.execPath, "-e", 'console.log("hello-probe")'],
      process.cwd(),
      5_000,
    );
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("hello-probe");
  });

  test("kills the full process group on timeout so no grandchild survives", async () => {
    const started = performance.now();
    const res = await runSubprocess(
      ["sh", "-c", "sleep 30 & echo $!; wait"],
      process.cwd(),
      150,
    );
    const elapsedMs = performance.now() - started;
    expect(res.timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(1_800);

    const grandchildPid = Number(res.stdout.trim().split(/\s+/u)[0]);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
