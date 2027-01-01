import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWindowsRun,
  verifyWindowsDownload,
} from "../windowsReleaseArtifacts";
import { writeWindowsReleaseBundle } from "./releaseFixtures.testUtils";

const commit = "a".repeat(40);
const run = {
  event: "workflow_dispatch",
  conclusion: "success",
  head_sha: commit,
  path: ".github/workflows/electrobun-windows.yml",
};
test("publication requires the successful manual workflow at the local commit", () => {
  expect(() => assertWindowsRun(run, commit)).not.toThrow();
  for (const mismatch of [
    { event: "pull_request" },
    { conclusion: "failure" },
    { head_sha: "b".repeat(40) },
    { path: ".github/workflows/ci.yml" },
  ])
    expect(() => assertWindowsRun({ ...run, ...mismatch }, commit)).toThrow();
});

for (const tier of ["staging", "production"]) {
  test(`${tier} downloads validate tier, commit, platform, and every payload digest`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "windows-release-test-"));
    try {
      const names = await writeWindowsReleaseBundle({ dir, tier, commit });
      expect(await verifyWindowsDownload(dir, tier, commit)).toEqual(names);
      await expect(
        verifyWindowsDownload(dir, tier, "b".repeat(40)),
      ).rejects.toThrow("provenance");
      await expect(
        verifyWindowsDownload(
          dir,
          tier === "staging" ? "production" : "staging",
          commit,
        ),
      ).rejects.toThrow("provenance");
      await Bun.write(join(dir, names.archive), "tampered");
      await expect(verifyWindowsDownload(dir, tier, commit)).rejects.toThrow(
        "checksum",
      );
      await rm(join(dir, names.archive));
      await symlink(join(dir, names.installer), join(dir, names.archive));
      await expect(verifyWindowsDownload(dir, tier, commit)).rejects.toThrow(
        "non-regular",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
