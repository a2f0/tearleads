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

  test("returns promptly on timeout even when a grandchild keeps stdout open", async () => {
    const started = performance.now();
    const res = await runSubprocess(
      ["sh", "-c", "sleep 3 & echo started; wait"],
      process.cwd(),
      150,
    );
    const elapsedMs = performance.now() - started;
    expect(res.timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(1_800);
  });
});
