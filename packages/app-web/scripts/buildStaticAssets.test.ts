import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildStaticAssets } from "./buildStaticAssets";

async function withTempDist(
  work: (distDir: string, distUrl: URL) => Promise<void>,
) {
  const tempRoot = await mkdtemp(join(tmpdir(), "tearleads-static-assets-"));
  const distDir = join(tempRoot, "dist");
  try {
    await work(distDir, pathToFileURL(`${distDir}/`));
  } finally {
    await rm(tempRoot, { force: true, recursive: true });
  }
}

test("buildStaticAssets copies Continuity dataset only for the demo variant", async () => {
  await withTempDist(async (distDir, distUrl) => {
    await buildStaticAssets({ distUrl, variant: "app" });
    expect(await Bun.file(join(distDir, "worker.js")).exists()).toBe(false);
    expect(await Bun.file(join(distDir, "engine-worker.js")).exists()).toBe(
      false,
    );
    expect(await Bun.file(join(distDir, "sqlite3-licenses.md")).exists()).toBe(
      true,
    );
    expect(await Bun.file(join(distDir, "manifest.webmanifest")).exists()).toBe(
      true,
    );
    expect(
      await Bun.file(join(distDir, "continuity/manifest.json")).exists(),
    ).toBe(false);
  });

  await withTempDist(async (distDir, distUrl) => {
    await buildStaticAssets({ distUrl, variant: "demo" });
    expect(await Bun.file(join(distDir, "manifest.webmanifest")).exists()).toBe(
      true,
    );
    expect(
      await Bun.file(join(distDir, "continuity/manifest.json")).exists(),
    ).toBe(true);
    expect(
      await Bun.file(join(distDir, "continuity/tearleads/seed.json")).exists(),
    ).toBe(true);
    expect(
      await Bun.file(
        join(distDir, "continuity/tearleads/expectations.json"),
      ).exists(),
    ).toBe(true);
    for (const pdf of [
      "alder-grove-statement-2026-09.pdf",
      "juniper-lane-mortgage-2026-09.pdf",
      "reyes-okafor-marriage-filing-2019.pdf",
    ]) {
      expect(
        await Bun.file(join(distDir, `continuity/tearleads/${pdf}`)).exists(),
      ).toBe(true);
    }
  });
});
