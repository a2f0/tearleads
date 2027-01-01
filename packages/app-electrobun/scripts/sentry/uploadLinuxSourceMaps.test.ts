import { expect, test } from "bun:test";
import {
  expectHostileMapRefused,
  expectRefusedUpload,
  expectUploadedBundleDigests,
  orgAuthToken,
  withSentryServers,
} from "./sentrySourceMapUpload.testUtils";
import { hostileMapVectors } from "./sentryStagedMaps.testUtils";
import {
  type LinuxUploadCase,
  runHostileLinuxUpload,
} from "./uploadLinuxSourceMaps.testUtils";

const withLinuxServers: typeof withSentryServers extends (
  prefix: string,
  failing: infer F,
  run: infer R,
) => infer Res
  ? (failing: F, run: R) => Res
  : never = (failing, run) =>
  withSentryServers("linux-sourcemap-upload-", failing, run);

test("the host uploads the container's staged pairs, byte for byte, under the checkout's release and the released target's dist, only to the intended endpoint", async () => {
  await withLinuxServers(false, async ({ bundlePath, intended, attacker }) => {
    const token = orgAuthToken(intended.url);
    const run = await runHostileLinuxUpload({
      intended: intended.url,
      attacker: attacker.url,
      token,
    });
    expect(run.code, run.output).toBe(0);
    expect(attacker.connections()).toBe(0);
    expect([...intended.authorizations]).toEqual([`Bearer ${token}`]);
    expect([...intended.projects]).toEqual(["tearleads-electrobun-staging"]);
    expect([...intended.releases]).toEqual([
      `tearleads-electrobun@${run.head} staging-app-linux-x64`,
    ]);
    expectUploadedBundleDigests(bundlePath, run.staged);
    expect(run.removed).toBe(true);
  });
}, 60000);

test("a failed upload stops the Linux release despite SENTRY_ALLOW_FAILURE", async () => {
  await withLinuxServers(true, async ({ intended, attacker }) => {
    const run = await runHostileLinuxUpload({
      intended: intended.url,
      attacker: attacker.url,
      token: orgAuthToken(intended.url),
    });
    expect(run.code, run.output).not.toBe(0);
    expect(run.output).toContain("release must not be published");
    expect(intended.requests.length).toBeGreaterThan(0);
    expect(attacker.connections()).toBe(0);
    expect(run.removed).toBe(true);
  });
}, 60000);

test.each([
  ["dirty", "clean Git checkout"],
  ["otherCommit", "not this clean checkout's HEAD"],
  ["linkedMap", "Unexpected desktop source-map staging contents"],
  ["foreignBundle", "not built from the release commit"],
  ["otherTarget", "expected staging-app-linux-x64"],
  ["foreignTargetBundle", "not built from the release commit for linux-x64"],
  ["macosTarget", "Usage: uploadDeferredSourceMaps.ts"],
  ["relativeDir", "Usage: uploadDeferredSourceMaps.ts"],
  ["launch", "must not run with BUN_INSPECT_PRELOAD"],
] satisfies [LinuxUploadCase, string][])(
  "%s staging or checkout refuses the upload before sending anything",
  async (kind, message) => {
    await withLinuxServers(false, async ({ intended, attacker }) => {
      const run = await runHostileLinuxUpload({
        intended: intended.url,
        attacker: attacker.url,
        token: orgAuthToken(intended.url),
        kind,
      });
      expectRefusedUpload(run, intended, attacker, message);
    });
  },
  60000,
);

test.each([...hostileMapVectors])(
  "a staged pair with %s pointing at a host file refuses the upload before sending anything",
  async (hostileMap) => {
    await withLinuxServers(false, async ({ intended, attacker }) => {
      const run = await runHostileLinuxUpload({
        intended: intended.url,
        attacker: attacker.url,
        token: orgAuthToken(intended.url),
        hostileMap,
      });
      expectHostileMapRefused(run, intended, attacker);
    });
  },
  60000,
);

test("Windows source maps upload under the Windows dist from the local host", async () => {
  await withLinuxServers(false, async ({ intended, attacker }) => {
    const run = await runHostileLinuxUpload({
      intended: intended.url,
      attacker: attacker.url,
      token: orgAuthToken(intended.url),
      kind: "windows",
    });
    expect(run.code, run.output).toBe(0);
    expect([...intended.releases]).toEqual([
      `tearleads-electrobun@${run.head} staging-app-win-x64`,
    ]);
    expect(attacker.connections()).toBe(0);
  });
}, 60000);
