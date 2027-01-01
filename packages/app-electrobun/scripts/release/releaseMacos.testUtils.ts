import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  r2ReleaseAmbientCredentials,
  r2ReleaseStorageStub,
} from "./r2Release.testUtils";
import {
  awsReleaseStub,
  bunLaunchLeakProbe,
  copyElectrobunScripts,
  readLogLines,
  readPublishedFiles,
  spawnAndCapture,
  writeExecutables,
} from "./releaseFixtures.testUtils";

// The release shell exports every shared.env and app.env name; only the Sentry
// wrapper may hold the upload token, so no other child may inherit it. No child
// may inherit the Bun variables that add env files, preloads or a debugger
// either.
const tokenLeakProbe = [
  '[ -z "$SENTRY_AUTH_TOKEN" ] || echo token-leak >> "$RELEASE_TEST_LOG"',
  bunLaunchLeakProbe,
].join("\n");

// The stub Git reports a dirty checkout for the "dirty" failure, unless GIT_DIR
// points it at another, clean, checkout.
const gitStub = [
  "#!/bin/sh",
  'case "$*" in',
  '  "status "* | *" status "*) [ -n "$GIT_DIR" ] || [ "$RELEASE_TEST_FAILURE" != dirty ] || echo "?? bunfig.toml" ;;',
  '  *) printf "%s\\n" "$RELEASE_TEST_ROOT" ;;',
  "esac",
].join("\n");

// `tierKey` leaves the notarization key path unset, so signing must find the
// key in the selected tier's secrets folder, the only place it is written.
export async function runMacosRelease(
  args: string[],
  failure = "",
  ambient: Record<string, string> = {},
  tierKey = false,
) {
  // The release compares Git's physical top level with its own location.
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "tearleads-macos-release-")),
  );
  const log = join(root, "calls.log");
  try {
    const scripts = await copyElectrobunScripts(root, [
      "releaseMacos.sh",
      "macosSigning.sh",
      "publishMacosRelease.ts",
      "publishDesktopRelease.ts",
      "desktopReleaseStorage.ts",
    ]);
    const sourceRoot = join(import.meta.dirname, "../../../..");
    symlinkSync(join(sourceRoot, "packages/core"), join(root, "packages/core"));
    symlinkSync(join(sourceRoot, "node_modules"), join(root, "node_modules"));
    const channel = args[1] === "staging" ? "canary" : "stable";
    const app = channel === "canary" ? "Tearleads-canary" : "Tearleads";
    const oldInstaller =
      channel === "canary"
        ? "canary-macos-arm64-Tearleads-canary.dmg"
        : "macos-arm64-Tearleads.dmg";
    const oldArchive = `${channel}-macos-arm64-${app}.app.tar.zst`;
    const previousEntries: Record<string, string> = {
      [oldInstaller]: "previous installer",
      [`${oldInstaller}.sha256`]: "previous checksum",
      [oldArchive]: "previous archive",
      [`${channel}-macos-arm64-update.json`]: JSON.stringify({
        artifact: { file: oldArchive },
        version: "previous",
      }),
      [`${channel}-macos-arm64-download.json`]: JSON.stringify({
        installer: oldInstaller,
        checksum: `${oldInstaller}.sha256`,
      }),
    };
    await writeExecutables(root, {
      "bin/git": gitStub,
      "bin/uname": '#!/bin/sh\necho "Darwin arm64"',
      "bin/security": [
        "#!/bin/sh",
        '[ "$RELEASE_TEST_FAILURE" != signing ] || exit 7',
        "echo '1) hash \"Developer ID Application: Test (TEAM)\"'",
        "echo '2) hash \"Developer ID Application: Test (TEAM)\"'",
      ],
      "key.p8": "test-only-key",
      ...(tierKey
        ? {
            [`.secrets/${args[1] === "production" ? "prod" : "staging"}/AuthKey_test-key.p8`]:
              "test-only-key",
          }
        : {}),
      "terraform/scripts/run-downloads-stack.sh": r2ReleaseStorageStub,
      "terraform/scripts/common.sh": [
        'load_secrets_env() { printf "secrets %s\\n" "$1" >> "$RELEASE_TEST_LOG"; export SENTRY_AUTH_TOKEN=release-test-token; }',
        'validate_tf_state_env() { echo credentials >> "$RELEASE_TEST_LOG"; }',
      ],
      "scripts/lib/prepareWorkspace.sh": [
        "#!/bin/sh",
        'echo workspace >> "$RELEASE_TEST_LOG"',
        tokenLeakProbe,
        '[ "$RELEASE_TEST_FAILURE" != workspace ] || exit 5',
      ],
      "bin/bunx": `#!/bin/sh\necho dependencies >> "$RELEASE_TEST_LOG"\n${tokenLeakProbe}`,
      "scripts/lib/buildBrandImages.sh": `#!/bin/sh\necho icons >> "$RELEASE_TEST_LOG"\n${tokenLeakProbe}`,
      "packages/app-electrobun/scripts/buildElectrobun.sh": [
        "#!/bin/sh",
        'printf "build %s %s %s %s\\n" "$*" "$ELECTROBUN_RELEASE_TIER" "$BUN_PUBLIC_API_BASE_URL" "$BUN_PUBLIC_WS_URL" >> "$RELEASE_TEST_LOG"',
        tokenLeakProbe,
        '[ "$RELEASE_TEST_FAILURE" != build ] || exit 6',
        'cd "$RELEASE_TEST_ROOT/packages/app-electrobun"',
        '[ -f "$ELECTROBUN_APPLEAPIKEYPATH" ] || exit 9',
        'artifacts="$RELEASE_TEST_ROOT/packages/app-electrobun/build/artifacts"',
        'mkdir -p "$artifacts"',
        'if [ "$ELECTROBUN_RELEASE_TIER" = staging ]; then',
        "  channel=canary; app=TLStaging-canary; dmg=canary-macos-arm64-TLStaging-canary.dmg",
        "else",
        "  channel=stable; app=Tearleads; dmg=macos-arm64-Tearleads.dmg",
        "fi",
        'echo installer > "$artifacts/$dmg"',
        'platform=macos; arch=arm64; manifest_channel="$channel"',
        'case "$RELEASE_TEST_FAILURE" in manifest-platform) platform=linux ;; manifest-arch) arch=x64 ;; manifest-channel) manifest_channel=dev ;; esac',
        'printf \'{"channel":"%s","platform":"%s","arch":"%s","artifact":{"file":"%s-macos-arm64-%s.app.tar.zst"}}\' "$manifest_channel" "$platform" "$arch" "$channel" "$app" > "$artifacts/$channel-macos-arm64-update.json"',
        '[ "$RELEASE_TEST_FAILURE" = missing ] || echo archive > "$artifacts/$channel-macos-arm64-$app.app.tar.zst"',
      ],
      "bin/xcrun": [
        "#!/bin/sh",
        'echo stapler >> "$RELEASE_TEST_LOG"',
        tokenLeakProbe,
        '[ "$RELEASE_TEST_FAILURE" != notarization ] || exit 7',
      ],
      "bin/aws": awsReleaseStub(
        tokenLeakProbe,
        '[ "$RELEASE_TEST_FAILURE" != payload ] || exit 8\ncase "$3:$RELEASE_TEST_FAILURE" in *.sha256:checksum|*-update.json:metadata) exit 8 ;; esac',
      ),
      ...Object.fromEntries(
        Object.entries(previousEntries).map(([file, content]) => [
          `published/${file}`,
          content,
        ]),
      ),
    });
    symlinkSync(process.execPath, join(root, "bin/bun"));
    const previous = Object.fromEntries(
      Object.entries(previousEntries).map(([file, content]) => [
        file,
        `${content}\n`,
      ]),
    );
    const { exitCode, stdout, stderr } = await spawnAndCapture(
      ["bash", join(scripts, "releaseMacos.sh"), ...args],
      {
        cwd: root,
        env: {
          ...r2ReleaseAmbientCredentials,
          ...ambient,
          PATH: `${root}/bin:/usr/bin:/bin`,
          RELEASE_TEST_ROOT: root,
          RELEASE_TEST_LOG: log,
          RELEASE_TEST_FAILURE: failure,
          APP_STORE_CONNECT_KEY_ID: "test-key",
          APP_STORE_CONNECT_ISSUER_ID: "test-issuer",
          ...(tierKey ? {} : { ELECTROBUN_APPLEAPIKEYPATH: "key.p8" }),
        },
      },
    );
    return {
      exitCode,
      stdout,
      stderr,
      calls: await readLogLines(log),
      published: await readPublishedFiles(root),
      previous,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
