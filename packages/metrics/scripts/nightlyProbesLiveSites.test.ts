import { describe, expect, test } from "bun:test";
import { collectLiveSitesProbe, runSubprocess } from "./nightlyProbesLiveSites";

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

describe("collectLiveSitesProbe", () => {
  test("extracts agent-tool perf measure JSON and uses CSP fallback with remaining timeout budget", async () => {
    let fakeNow = 10_000;
    const fallbackBudgets: number[] = [];

    const result = await collectLiveSitesProbe("/repo", 30_000, {
      resolvePlaywrightFromDir: () => "/repo",
      now: () => fakeNow,
      runSubprocess: async (command) => {
        const url = command[3];
        if (url === "https://tearleads.com") {
          fakeNow += 5_000;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              readyMs: { median: 270, min: 255, max: 295, runs: 5 },
              requests: 14,
              transferredBytes: 313_000,
              networkDoneMs: 250,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        fakeNow += 8_000;
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "EvalError: Refused to evaluate a string (Content Security Policy)",
          timedOut: false,
        };
      },
      measureSiteWithLocatorFallback: async (url, _sel, _dir, remainingMs) => {
        fallbackBudgets.push(remainingMs);
        return {
          url,
          readyMedianMs: 1450,
          readyMinMs: 1400,
          readyMaxMs: 1520,
          requests: 4,
          transferredBytes: 2_210_000,
          networkDoneMs: 1420,
          runs: 5,
        };
      },
    });

    expect(result.status).toBe("ok");
    expect(result.sites[0]?.readyMedianMs).toBe(270);
    expect(result.sites[1]?.readyMedianMs).toBe(1450);
    // Fallback receives only the remaining budget (30_000 - 8_000 = 22_000), never another full 30_000.
    expect(fallbackBudgets).toEqual([22_000]);
  });

  test("marks probe failed when one site times out while preserving surviving site", async () => {
    const result = await collectLiveSitesProbe("/repo", 10_000, {
      resolvePlaywrightFromDir: () => "/repo",
      runSubprocess: async (command) => {
        if (command[3] === "https://tearleads.com") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              readyMs: { median: 280, min: 260, max: 300, runs: 5 },
              requests: 14,
              transferredBytes: 315_000,
              networkDoneMs: 265,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: -1, stdout: "", stderr: "", timedOut: true };
      },
    });
    expect(result.status).toBe("failed");
    expect(result.sites[0]?.readyMedianMs).toBe(280);
    expect(result.sites[1]?.readyMedianMs).toBeNull();
  });
});
