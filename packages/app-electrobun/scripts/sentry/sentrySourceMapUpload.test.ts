import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDesktopSentryRelease } from "../withSentryReleaseEnv";
import { hostedSentryEndpoint } from "./sentryCliUpload";
import {
  expectHostileMapRefused,
  expectRefusedUpload,
  expectUploadedBundleDigests,
  fixtureDsn,
  orgAuthToken,
  runHostileRelease,
  withSentryServers,
} from "./sentrySourceMapUpload.testUtils";
import { hostileMapVectors } from "./sentryStagedMaps.testUtils";

function manifestFiles(bundlePath: string) {
  const manifest = Bun.spawnSync(["unzip", "-p", bundlePath, "manifest.json"]);
  expect(manifest.exitCode).toBe(0);
  const files: { url: string; headers?: Record<string, string> }[] =
    Object.values(JSON.parse(manifest.stdout.toString()).files);
  return files;
}

const withDesktopServers: typeof withSentryServers extends (
  prefix: string,
  failing: infer F,
  run: infer R,
) => infer Res
  ? (failing: F, run: R) => Res
  : never = (failing, run) =>
  withSentryServers("desktop-sourcemap-upload-", failing, run);

test("the release uploads exactly the renderer and main-process URLs, only to the intended endpoint and .secrets organization, whatever the ambient Sentry configuration", async () => {
  await withDesktopServers(
    false,
    async ({ bundlePath, intended, attacker }) => {
      const token = orgAuthToken(intended.url);
      const run = await runHostileRelease({
        intended: intended.url,
        attacker: attacker.url,
        token,
      });
      expect(run.code, run.output).toBe(0);
      expect(attacker.connections()).toBe(0);
      expect(intended.requests).toContain(
        "POST /api/0/organizations/test-org/chunk-upload/",
      );
      expect([...intended.authorizations]).toEqual([`Bearer ${token}`]);
      expect(
        intended.requests.filter(
          (request) => !request.includes(" /api/0/organizations/test-org/"),
        ),
      ).toEqual([]);
      expect([...intended.projects]).toEqual(["tearleads-electrobun-staging"]);
      expect(
        [...intended.releases].map((release) => release.split(" ")[1]),
      ).toEqual(["staging-app-macos-arm64"]);
      expect(run.buildDsn).toBe(fixtureDsn);
      const files = manifestFiles(bundlePath);
      expect(files.map((file) => file.url).sort()).toEqual([
        "app:///bun/index.js",
        "app:///bun/index.js.map",
        "app:///chunk-a1b2c3.js",
        "app:///chunk-a1b2c3.js.map",
      ]);
      for (const file of files.filter(({ url }) => url.endsWith(".js"))) {
        const headers = Object.fromEntries(
          Object.entries(file.headers ?? {}).map(([name, value]) => [
            name.toLowerCase(),
            value,
          ]),
        );
        const { sourcemap } = headers;
        expect(sourcemap).toBe(`${file.url.split("/").at(-1)}.map`);
      }
      // Only the staged files' own bytes, never a rewritten map or a host file.
      const uploaded = expectUploadedBundleDigests(
        bundlePath,
        run.staged ?? {},
      );
      expect(Buffer.concat(Object.values(uploaded)).includes(run.canary)).toBe(
        false,
      );
    },
  );
}, 60000);

test.each([...hostileMapVectors])(
  "a staged pair with %s pointing at a host file stops the release before sending anything",
  async (hostileMap) => {
    await withDesktopServers(false, async ({ intended, attacker }) => {
      const run = await runHostileRelease({
        intended: intended.url,
        attacker: attacker.url,
        token: orgAuthToken(intended.url),
        hostileMap,
      });
      expectHostileMapRefused(run, intended, attacker);
      expect(run.built).toBe(true);
    });
  },
  60000,
);

test("a failed upload fails the release despite SENTRY_ALLOW_FAILURE in the environment and dotenv files", async () => {
  await withDesktopServers(true, async ({ intended, attacker }) => {
    const run = await runHostileRelease({
      intended: intended.url,
      attacker: attacker.url,
      token: orgAuthToken(intended.url),
    });
    expect(run.code, run.output).not.toBe(0);
    expect(run.output).toContain(
      "Desktop source map upload failed; release must not be published",
    );
    expect(intended.requests.length).toBeGreaterThan(0);
    expect(attacker.connections()).toBe(0);
  });
}, 60000);

const hostileReleaseRefusals: readonly [
  string,
  {
    tokenUrl?: "intended" | "attacker";
    tmp?: "clean" | "hostileAncestor" | "shared";
    launchVariable?: "BUN_OPTIONS" | "BUN_INSPECT_PRELOAD";
    expectedMessage: string;
    expectedBuilt: boolean;
  },
][] = [
  [
    "a token embedding another URL stops the release before building or sending anything",
    {
      tokenUrl: "attacker",
      expectedMessage: "does not embed an allowed Sentry URL",
      expectedBuilt: false,
    },
  ],
  [
    "sentry-cli never runs below an inherited .sentryclirc or .env",
    {
      tmp: "hostileAncestor",
      expectedMessage: "Refusing to run sentry-cli below",
      expectedBuilt: true,
    },
  ],
  [
    "sentry-cli never runs below a directory another user can write",
    {
      tmp: "shared",
      expectedMessage: "another user could write there",
      expectedBuilt: true,
    },
  ],
  [
    "a release with BUN_OPTIONS stops before building or sending anything",
    {
      launchVariable: "BUN_OPTIONS",
      expectedMessage: "must not run with BUN_OPTIONS",
      expectedBuilt: false,
    },
  ],
  [
    "a release with BUN_INSPECT_PRELOAD stops before building or sending anything",
    {
      launchVariable: "BUN_INSPECT_PRELOAD",
      expectedMessage: "must not run with BUN_INSPECT_PRELOAD",
      expectedBuilt: false,
    },
  ],
];

for (const [title, spec] of hostileReleaseRefusals) {
  test(title, async () => {
    await withDesktopServers(false, async ({ intended, attacker }) => {
      const run = await runHostileRelease({
        intended: intended.url,
        attacker: attacker.url,
        token: orgAuthToken(
          spec.tokenUrl === "attacker" ? attacker.url : intended.url,
        ),
        ...(spec.tmp ? { tmp: spec.tmp } : {}),
        ...(spec.launchVariable ? { launchVariable: spec.launchVariable } : {}),
      });
      expectRefusedUpload(run, intended, attacker, spec.expectedMessage);
      expect(run.built).toBe(spec.expectedBuilt);
    });
  }, 60000);
}

test.each([
  "BUN_OPTIONS",
  "BUN_INSPECT",
  "BUN_INSPECT_CONNECT_TO",
  "BUN_INSPECT_NOTIFY",
  "BUN_INSPECT_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_FALLBACK_LIBRARY_PATH",
])(
  "a release started with %s refuses it before reading secrets",
  async (name) => {
    const root = await mkdtemp(join(tmpdir(), "desktop-release-launch-"));
    try {
      await expect(
        runDesktopSentryRelease({
          packageRoot: root,
          repoRoot: root,
          command: ["false"],
          env: { ELECTROBUN_RELEASE_TIER: "staging", [name]: "1" },
          endpoint: hostedSentryEndpoint,
        }),
      ).rejects.toThrow(`Desktop Sentry releases must not run with ${name}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
