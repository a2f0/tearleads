import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseProbeOutput } from "../src/apiSurfaceLogic";

const probePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "probeApiRoutes.ts",
);
const fixtureRoot = await mkdtemp(join(tmpdir(), "metrics-api-probe-"));

afterAll(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

/** A fake API package whose files export Hono-shaped route tables. */
async function apiFixture(
  name: string,
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const apiDir = join(fixtureRoot, name);
  for (const [file, source] of Object.entries(files)) {
    await mkdir(join(apiDir, "src"), { recursive: true });
    await writeFile(join(apiDir, "src", file), source, "utf8");
  }
  return apiDir;
}

function honoLike(routes: readonly { method: string; path: string }[]): string {
  return `{ routes: ${JSON.stringify(routes)}, fetch() { return new Response(); } }`;
}

function probe(apiDir: string): string {
  return execFileSync("bun", [probePath, apiDir], {
    cwd: apiDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("probeApiRoutes", () => {
  test("prefers routeApp from src/routeApp.ts and survives app logging, even unterminated", async () => {
    const apiDir = await apiFixture("route-app-era", {
      "routeApp.ts": `console.log("booting");\nprocess.stdout.write("no trailing newline");\nexport const routeApp = ${honoLike(
        [
          { method: "ALL", path: "*" },
          { method: "GET", path: "/" },
        ],
      )};`,
      "index.ts": `export const app = ${honoLike([{ method: "GET", path: "/stale" }])};`,
    });
    expect(parseProbeOutput(probe(apiDir))).toEqual([
      { method: "ALL", path: "*" },
      { method: "GET", path: "/" },
    ]);
  });

  test("falls back to app from src/index.ts before routeApp.ts existed", async () => {
    const apiDir = await apiFixture("index-era", {
      "index.ts": `export const app = ${honoLike([{ method: "POST", path: "/auth/challenge" }])};\nexport default { port: 3001 };`,
    });
    expect(parseProbeOutput(probe(apiDir))).toEqual([
      { method: "POST", path: "/auth/challenge" },
    ]);
  });

  function probeError(apiDir: string): string {
    try {
      probe(apiDir);
    } catch (error) {
      return typeof error === "object" && error !== null && "stderr" in error
        ? String(error.stderr)
        : "";
    }
    return "";
  }

  test("fails loudly when no Hono app is exported", async () => {
    const noFetch = await apiFixture("no-app", {
      "routeApp.ts": "export const routeApp = { routes: [] };",
    });
    expect(probeError(noFetch)).toContain("No Hono app found");
    const malformed = await apiFixture("malformed-routes", {
      "routeApp.ts": `export const routeApp = { routes: [{ method: "GET" }], fetch() {} };`,
    });
    expect(probeError(malformed)).toContain("No Hono app found");
  });
});
