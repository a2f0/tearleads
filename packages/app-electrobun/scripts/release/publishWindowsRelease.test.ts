import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { r2ReleaseStorageStub } from "./r2Release.testUtils";
import {
  copyElectrobunScripts,
  createExecutableWriter,
  spawnAndCapture,
  writeWindowsReleaseBundle,
} from "./releaseFixtures.testUtils";

for (const [tier, failure] of [
  ["staging", ""],
  ["production", ""],
  ["staging", "commit"],
  ["staging", "checksum"],
  ["staging", "sentry"],
]) {
  test(`${tier} Windows publication gate: ${failure || "success"}`, async () => {
    if (!tier) throw new Error("Missing test tier");
    const commit = "a".repeat(40);
    const { PATH: inheritedPath } = process.env;
    const root = await mkdtemp(join(tmpdir(), "publish-windows-"));
    const bin = join(root, "bin");
    const published = join(root, "published");
    const channel = tier === "staging" ? "canary" : "stable";
    const appName = tier === "staging" ? "Tearleads-canary" : "Tearleads";
    const write = createExecutableWriter(root, false);
    try {
      await mkdir(published);
      await write(
        "bin/aws",
        '#!/bin/sh\n[ -f "$PUBLISH_TEST_MAPS" ] || exit 9\nkey="$(basename "$4")"\nprintf "%s\\n" "$key" >> "$PUBLISH_TEST_LOG"\ncp "$3" "$PUBLISH_TEST_OUTPUT/$key"\n',
      );
      const names = await writeWindowsReleaseBundle({
        dir: root,
        tier,
        commit,
        installerContent: "windows installer",
        archiveContent: "windows update",
        manifestCommit: failure === "commit" ? "b".repeat(40) : commit,
      });
      if (failure === "checksum")
        await Bun.write(join(root, names.archive), "tampered");
      const scripts = await copyElectrobunScripts(root, [
        "publishWindowsRelease.ts",
        "publishDesktopRelease.ts",
        "desktopReleaseStorage.ts",
        "windowsReleaseArtifacts.ts",
      ]);
      await Bun.write(
        join(root, "terraform/scripts/run-downloads-stack.sh"),
        r2ReleaseStorageStub,
      );
      const entry = join(scripts, "publishWindowsRelease.ts");
      await Bun.write(
        join(root, "publish.ts"),
        `import { publishWindowsRelease } from ${JSON.stringify(entry)};
await publishWindowsRelease({ artifacts: ${JSON.stringify(root)}, tier: ${JSON.stringify(tier)}, commit: ${JSON.stringify(commit)}, uploadSourceMaps: async () => {
  if (${JSON.stringify(failure)} === "sentry") throw new Error("Sentry upload failed");
  await Bun.write("sentry-complete", "uploaded");
} });`,
      );
      const { exitCode: code, stderr: output } = await spawnAndCapture(
        [process.execPath, join(root, "publish.ts")],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${bin}:${inheritedPath}`,
            PUBLISH_TEST_MAPS: join(root, "sentry-complete"),
            PUBLISH_TEST_LOG: join(root, "uploads.log"),
            PUBLISH_TEST_OUTPUT: published,
          },
        },
      );
      if (failure) {
        expect(code, output).not.toBe(0);
        expect(await readdir(published)).toEqual([]);
        expect(await Bun.file(join(root, "uploads.log")).exists()).toBe(false);
        expect(await Bun.file(join(root, "sentry-complete")).exists()).toBe(
          false,
        );
        expect(output).toContain(
          failure === "sentry"
            ? "Sentry upload failed"
            : failure === "commit"
              ? "provenance"
              : "checksum",
        );
        return;
      }
      expect(code, output).toBe(0);
      const prefix = `${channel}-win-x64`;
      const discovery = await Bun.file(
        join(published, `${prefix}-download.json`),
      ).json();
      expect(discovery.installer).toMatch(
        new RegExp(`^${prefix}-[a-f0-9]{64}-${appName}-Setup.zip$`),
      );
      expect(await Bun.file(join(published, discovery.installer)).text()).toBe(
        "windows installer",
      );
      expect(
        await Bun.file(join(published, discovery.checksum)).text(),
      ).toEndWith(`  ${discovery.installer}\n`);
      const update = await Bun.file(
        join(published, `${prefix}-update.json`),
      ).json();
      expect(await Bun.file(join(published, update.artifact.file)).text()).toBe(
        "windows update",
      );
      expect(
        (await Bun.file(join(root, "uploads.log")).text())
          .trim()
          .split("\n")
          .slice(-2),
      ).toEqual([`${prefix}-update.json`, `${prefix}-download.json`]);
      expect(await readdir(published)).toHaveLength(5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
