# app-electrobun

The macOS, Linux, and Windows deployment target. It runs the
[shared app](../app/README.md) in an [Electrobun](https://electrobun.dev)
window whose main process runs on Bun, and owns the desktop releases.

## Development

After `bun install --frozen-lockfile` at the repository root, prepare the SDK
before opening this package in an editor or invoking TypeScript directly:

```sh
bun run --cwd packages/app-electrobun prepare:devkit
```

Electrobun 2's npm version selects its paired Hutch toolchain and SDK. The first
command downloads and verifies that toolchain, then projects the SDK into the
ignored `.hutch/devkit/` directory. Its TypeScript config must exist before the
editor or `tsc` resolves the package. Root `build:packages` and `check:fast` prepare
it automatically. The repository's TypeScript rules take precedence over the
SDK config; the package lists its vendor compatibility exceptions explicitly.

The pinned npm package, Electrobun 2.0.4, selects Hutch 0.28.1. Its
[bootstrap](https://github.com/blackboardsh/electrobun/blob/v2.0.4/npm/electrobun/bin/resolve-hutch.cjs)
checks the release index's archive size and SHA-256, then validates cached
launcher/engine hashes. It reuses `~/.hutch/` on subsequent runs. Once the
selected release is cached,
`DASH_RELEASE_OFFLINE=1 bun run --cwd packages/app-electrobun prepare:devkit`
works without downloading. A fresh CI runner downloads the paired release.
Deleting `.hutch/devkit/` requires rerunning preparation before standalone
`bun tsc --build` or `bun run lint:knip:all` / `bun run lint:knip:production`.

Run [`./scripts/dev/runElectrobun.sh`](../../scripts/dev/runElectrobun.sh) from
the repository root (or
`bun run --cwd packages/app-electrobun dev`) to start the desktop app. Arguments
such as `--reset` are forwarded to the package launcher. Use
`bun run --cwd packages/app-electrobun build:dev` to build it. The main process
runs on Bun. Renderer settings are explicit build-time defines:
`BUN_PUBLIC_API_BASE_URL` defaults to localhost, `BUN_PUBLIC_WS_URL` defaults to
the backend events endpoint, and the build wrapper stamps
`BUN_PUBLIC_APP_VERSION` and `BUN_PUBLIC_GIT_SHA`. Unset settings compile to
`undefined`, so a WebView never needs a Node `process` global.

Linux and Windows builds bundle and use Electrobun's pinned CEF renderer. On
Windows, this pins Chromium to the app release independently of the machine's
WebView2 installation and update cycle. macOS builds use the native WKWebView
and explicitly disable CEF bundling. These settings apply to both development
and release builds in [`electrobun.config.ts`](electrobun.config.ts).

The packaging step emits the renderer HTML and assets together with Bun,
PDF.js worker/assets, Loro's WASM, and the required platform native Rust shared
library (`packages/core/pkg/native/*`). Retired WebView OPFS worker/WASM
fallback assets (`worker.js`, `engine-worker.js`, `sqlite3.wasm`,
`sqlite3-licenses.md`, `tearleads_engine_wasm.wasm`) are neither bundled nor
served. Both packaged and development apps use `http://127.0.0.1:3002` so
localStorage and IndexedDB retain the same origin after a restart.

### Native Rust storage and engine (greenfield cutover)

All desktop platforms — macOS, Linux (local and Docker release), and Windows
(CI and release) — compile and bundle `@tearleads/core`'s native shared library
(`packages/core/pkg/native/libtearleads_native.{dylib,so}` or
`tearleads_native.dll`). They run the full native Rust Tearleads engine
(`SQLite3MultipleCiphers` ChaCha20, HMAC-named encrypted disk blobs, Loro CRDTs,
FTS5, and ViewModels under `Utils.paths.userData/native-engine`) directly in the
Bun main process over `@tearleads/core/native`, authenticated by a per-launch
token delivered exclusively through Electrobun's native `BrowserWindow` preload.
The renderer wires [`createElectrobunHostConfig`](src/renderer/electrobunHostConfig.ts)
directly to [`createElectrobunNativeEngineClient`](src/renderer/electrobunNativeEngineClient.ts)
(running HTTP, WebSocket, and timer sync effects in-process inside the Bun main
process via `libtearleads_native` ABI v7 `NativeSyncDriver`, with no WebView JS
sync runner), OS keychain wrapping, and native app-data keyring manifests
(`Utils.paths.userData/native-keyring/`, with lazy migration from pre-existing
WebView IndexedDB manifests) with `releaseDatabaseOnPageHide: false` (skipping
browser OPFS worker termination while `createElectrobunNativeEngineClient`
still closes its main-process handle and `NativeSyncDriver` on `pagehide` and
reloads if the main-process handle closes unexpectedly), failing
closed if the preload bridge config is missing instead of falling back to
WebView workers.

This is an intentional greenfield cutover with no legacy OPFS migration. Local
`dev`, macOS releases, Linux Docker releases (`linuxRelease.Dockerfile`), and
Windows CI/release builds (`electrobun-windows.yml`) all require
`packages/core/pkg/native/<lib>` (`bun run --filter=@tearleads/core build:native`,
run automatically by `runElectronbun.sh`, `prepareWorkspace.sh`, the Docker
`rust-builder` stage, and the Windows workflow) and fail closed at package time
and startup if the library or preload bridge config is missing.

## macOS releases

Build locally on an Apple silicon Mac with Xcode, Bun, and the AWS CLI
installed. These scripts load the selected tier's `.secrets/<tier>/shared.env`
and `app.env` and select its API, WebSocket, Sentry, and download bucket.

```sh
scripts/release/buildMacosStagingRelease.sh
scripts/release/buildMacosRelease.sh

# Build, sign, notarize, verify, and upload to the matching R2 bucket:
scripts/release/uploadMacosStagingRelease.sh
scripts/release/uploadMacosRelease.sh
```

Equivalent package commands are `build:staging`, `build:release`,
`upload:staging`, and `upload:release`. Each upload command builds fresh artifacts
before publishing. Staging uses Electrobun's `canary` channel and production uses
`stable`; the apps have separate channel data directories.

On macOS, staging uses the app name **TL Staging**, matching mobile, and the
window title **TL Staging**. Hutch adds its channel suffix to the bundle and
volume (`TL Staging-canary.app` / `TL Staging-canary`) and removes spaces from
artifact filenames. Production uses **Tearleads**.

Like the iOS and Android wrappers, `*Release.sh` defaults to production and
`*StagingRelease.sh` selects staging. Each supports `--help` and accepts no tier
argument. Dispatch is shared in
[`scripts/release/desktopRelease.sh`](../../scripts/release/desktopRelease.sh).
After their clean-checkout checks, the macOS and Linux drivers run
[`scripts/lib/prepareWorkspace.sh`](../../scripts/lib/prepareWorkspace.sh),
which installs the locked dependencies and runs `turbo run build` for
`@tearleads/core` (`tearleads-wasm`, `tearleads-engine-wasm`, and
`tearleads-native`), so a release after a pull needs no manual `bun install`.

Signing uses the installed Developer ID Application identity. Set
`ELECTROBUN_DEVELOPER_ID` if more than one is installed. Notarization uses
`APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, and
`.secrets/<tier>/AuthKey_<key-id>.p8`, matching the existing iOS credentials. The
`ELECTROBUN_APPLEAPIKEY`, `ELECTROBUN_APPLEAPIISSUER`, and
`ELECTROBUN_APPLEAPIKEYPATH` variables can override those values. The private key
must be accessible to `codesign`; the existing
[`scripts/keychain/authorizeCodesignPartitionList.sh`][file-1] helper runs in
the owner's
interactive Terminal when macOS requires keychain authorization.

The `postBuild` hook packages the final renderer, PDF.js worker/assets, Loro
WASM, and `pkg/native/*` (excluding retired WebView worker/WASM fallback
assets) before Electrobun signs or archives the app. For a release tier the
hook also stages source maps outside the app, under a Sentry dist naming the
tier and the target Hutch built, and removes every map before signing; the
build wrapper uploads them afterwards. Release icons come from
the shared Tearleads SVG, with a transparent 12.5% inset on each macOS icon edge.
The macOS `postWrap` hook restores the expanded app from the wrapper's payload
before Hutch signs, notarizes, and creates the DMG. This lets the app launch
from the read-only disk image; the self-extracting wrapper otherwise fails while
trying to replace itself there. Drag Tearleads to Applications to install it.
Hutch also generates and publishes the compressed update archive.
Artifacts and SHA-256 checksums are written to the ignored `build/artifacts/`
directory. Uploads publish DMGs, matching checksums, and full update archives
under immutable filenames containing their SHA-256 digests. Publication reads
the tier's `release_storage` Terraform output and uses bucket-scoped R2
credentials with the AWS CLI's S3 protocol. Apply
`terraform/stacks/<tier>/downloads` first. Public origins are
`https://downloads.tearleads.com` and `https://downloads-staging.tearleads.com`.
Update and download discovery documents are replaced only after all payloads
succeed, so a failed upload preserves previously published releases. Discovery
uses revalidating cache headers; immutable artifacts may be cached for a year.
Delta patches are disabled; full update archives are published with each build.

| Tier | Public origin hostname | Local installer |
| --- | --- | --- |
| Production | `downloads.tearleads.com` | `macos-arm64-Tearleads.dmg` |
| Staging | `downloads-staging.tearleads.com` | `canary-macos-arm64-TLStaging-canary.dmg` |

Redeploy the website after publishing: its build resolves the environment's
`<channel>-macos-arm64-download.json` into a matched pair of immutable installer
and checksum links. An unavailable discovery document falls back to a pinned,
verified release. The publisher never overwrites a published immutable
artifact. The macOS scripts publish macOS ARM64. See
[Electrobun distribution](https://framework.blackboard.sh/electrobun/guides/bundling-and-distribution/)
for platform packaging and native runner requirements.

Run `bun run --cwd packages/app-electrobun test:release-packaging` on an
Apple silicon Mac after preparing the devkit to exercise the real native
packaging pipeline in a temporary project. It verifies the final renderer,
native Rust library, and PDF assets in the update archive, confirms retired
WebView worker/WASM fallback assets are absent, and confirms a failed packaging
hook stops before signing or artifact creation. It publishes through fixture
Terraform
outputs and a fake S3 command, and uses Electrobun's actual updater to validate
the manifest, resolve and read
the published archive, and check its build hash. This probe uses no signing
or cloud credentials: the app uses ad-hoc signing and skips notarization. It also
mounts the DMG read-only, verifies the app's code signature, checks its expanded
app against the update payload, and launches through the native executable into
a test-only Bun preload with an isolated home directory.
Pass `--staging` to exercise the actual TL Staging configuration, its window
title, bundle and DMG volume names, and renamed updater/download artifacts:

```sh
bun run --cwd packages/app-electrobun test:release-packaging --staging
```

## Linux releases from Docker

Run these commands from a checkout with Docker running:

```sh
scripts/release/buildLinuxStagingRelease.sh
scripts/release/buildLinuxRelease.sh

# Build, verify, and upload to the matching R2 bucket:
scripts/release/uploadLinuxStagingRelease.sh
scripts/release/uploadLinuxRelease.sh
```

The upload commands build before publishing. Equivalent package commands are
`build:linux:staging`, `build:linux:release`, `upload:linux:staging`, and
`upload:linux:release`, run with `bun run --cwd packages/app-electrobun <command>`.
The shorter `build:linux` and `upload:linux` commands are production aliases
and accept no tier argument.
They build Linux x64 in an Ubuntu 24.04 container with Bun pinned to the
repository version and Electrobun pinned by the lockfile. On Apple silicon,
disable Docker Desktop's **Use Rosetta for x86_64/amd64 emulation** setting to
use QEMU: the paired Hutch binary fails under Rosetta with `bss_size overflow`.
Emulated builds take longer than native Linux x64 builds. Linux CEF launches
renderer processes directly (`no-zygote`), allowing the packaged app to run
under QEMU as well as on native Linux.

The pinned [Electrobun Linux wrapper](https://github.com/blackboardsh/electrobun/blob/v2.0.4/package/src/native/linux/nativeWrapper.cpp)
already sets `settings.no_sandbox = true`. `no-zygote` changes process startup
without changing that sandbox setting. The additional renderer startup cost is
accepted so the exact published application can pass installation and
persistence checks under QEMU; the application uses one main window.

The development launcher runs Turbo explicitly with Bun, including when the
Linux smoke test uses an isolated home directory. The container ships Bun and
does not require a separate Node executable for this launcher.

Only Git-tracked working files, plus the `@tearleads/core` WASM bundle the host
builds so the container needs no `wasm32` targets or `wasm-opt`, enter the
Docker context; a pinned `rust-builder` stage inside
[`linuxRelease.Dockerfile`](scripts/linuxRelease.Dockerfile) compiles
`linux/amd64` `libtearleads_native.so` before packaging. Stage new source files
before building. Host `node_modules`, other ignored build output, `.git`, and
`.secrets` are excluded. The host supplies the source commit
and public desktop Sentry DSNs as build arguments; R2 credentials and the Sentry
upload token stay on the host. Local source edits are included in build mode.
Upload refuses staged, unstaged, or untracked files before any Bun process runs,
so the release identity names the committed source. Both release drivers resolve
their own checkout through symlinks and clear inherited `GIT_*` variables.
Clean-source checks disable `core.excludesFile` and `core.fsmonitor`: host
ignore rules cannot hide untracked Bun configuration, and Git cannot run a
filesystem-monitor hook. The Linux Docker context listing also disables
filesystem-monitor hooks.

The container build stages source maps outside the app and removes every map
from the build directory, but uploads nothing
(`TEARLEADS_ELECTROBUN_SOURCEMAP_UPLOAD=deferred`, honoured only without `.git`).
Upload then copies the staged maps to a private host temporary directory and
runs
[`scripts/uploadDeferredSourceMaps.ts`](scripts/uploadDeferredSourceMaps.ts),
which requires the source commit to
be the clean checkout's `HEAD`, accepts exactly the renderer and main-process
pairs as regular files under the `linux-x64` dist that
[`releaseLinux.sh`](scripts/releaseLinux.sh) names
(never the host's own platform), and uploads them with the token from the
tier's `.secrets/<tier>/shared.env`. Maps upload before the installation check,
so its first errors can symbolicate; a failed or partial upload stops before
R2. Build mode uploads no maps. The artifact check refuses any `.map` in the
artifacts.

Artifacts are copied to `build/linux-x64/<production|staging>/`, separate from
macOS artifacts. The reusable Docker image is `tearleads-linux-release:<tier>`.
The installer is a `.tar.gz` containing Electrobun's setup executable; the
updater uses a separate `.tar.zst`. Both use the same immutable R2 publication
and matched checksum/discovery scheme as macOS, with the prefix
`stable-linux-x64` or `canary-linux-x64`.

Redeploy [`packages/website`](../website/) after publishing to refresh its Linux
download link.
The public `/downloads/linux` page explains desktop dependencies and installation.

The build checks the installer contents, the updater's archive hash,
`libtearleads_native.so` (ELF64 x86_64 header and `dlopen` ABI version), the
renderer assets, and the absence of retired WebView worker/WASM fallback
assets. Upload also installs the archive and verifies CEF
persistence before touching R2. To install the archive and reopen the installed
CEF app twice in an isolated container, run:

```sh
docker run --rm --platform linux/amd64 --shm-size=1g --user 1000:1000 \
  tearleads-linux-release:production \
  bash packages/app-electrobun/scripts/testLinuxRelease.sh production
```

The test enables CEF's DevTools port only in its child processes and reuses the
persistence probe to verify that the same encrypted local database survives
reopening. The published release keeps remote debugging disabled by default.

## Native persistence checks

On Windows, exercise the native build and encrypted identity database restart:

```sh
bun run --cwd packages/app-electrobun test:windows-persistence

# Match CI's native RPC port-conflict regression:
pwsh ./packages/app-electrobun/scripts/testWindowsPortConflict.ps1
```

The Windows CEF persistence CI job runs this check on a native Windows runner
through
[`scripts/testWindowsPortConflict.ps1`](scripts/testWindowsPortConflict.ps1).
That wrapper holds the native
host transport's first candidate port (50000) exclusively, verifies that an
SO_REUSEADDR bind on it receives access denied, then requires the app to
select a later internal websocket port on each launch. If an outside reservation
or listener prevents the test from owning 50000, it reports that condition and
runs the persistence checks without those forced-conflict assertions.
The application origin remains `http://127.0.0.1:3002` across both launches.
It verifies bundled CEF selection and reuses the Linux storage probe to confirm
that a populated encrypted native SQLite database reopens after a process
restart, a full-document navigation to `/app/contacts`, and a back navigation to
the initial route, and that retired WebView fallback routes (`/worker.js`,
`/engine-worker.js`, `/sqlite3.wasm`, `/sqlite3-licenses.md`,
`/tearleads_engine_wasm.wasm`) return HTTP 404. Because desktop SQLite runs
in-process over the Bun native bridge rather than in a WebView OPFS worker, CEF
back/forward-cache navigations do not hold exclusive OPFS handles and do not
rely on OPFS worker eviction (persisted `pageshow` restores reload cleanly onto
fresh native handles).
The local test requires Bun and Git Bash and isolates storage in a temporary
`LOCALAPPDATA` directory.

On Linux, bundling CEF keeps desktop rendering, IndexedDB, and DevTools
behavior consistent across distributions. The WebView storage constraints for
browser and legacy mobile targets are in
[soft limits](../../docs/limits-soft.md#client-sqlite-and-opfs).

On a Linux desktop, exercise that native boundary and a real process restart:

```sh
bun run --cwd packages/app-electrobun test:linux-persistence
```

The smoke test builds the dev bundle (which runs native Rust
`SQLite3MultipleCiphers` + atomic disk blobs in both local dev and Docker
release runs), launches bundled CEF twice with an isolated home directory,
verifies the native SQLite bridge and persisted `.sqlite3` database file on
disk, and confirms the populated identity database reopens after relaunch.
It requests a native X11 window close and requires a successful
process exit before restarting, so CEF can flush its storage. Forced termination
is reserved for failure cleanup. The test-only close helper uses XRes to restrict
requests to the launcher's process group. A C compiler and X11/XRes development
headers are required (`build-essential libx11-dev libxres-dev` on Ubuntu); the
release test image includes them.

The dev smoke tests use CEF's development DevTools endpoint. The Linux release
probe enables it only for the launched test process through
`ELECTROBUN_CEF_REMOTE_DEBUGGING_PORT`. Electrobun
[disables remote debugging by default for canary and stable builds](https://github.com/blackboardsh/electrobun/blob/v2.0.4/package/src/native/shared/chromium_flags.test.cpp#L23).

See the [dependency upgrade notes](../../docs/dependency-upgrades.md) when
changing the toolchain.

## Windows releases from GitHub Actions

The **Electrobun Windows** workflow has a manual `tier` selector: `staging`,
`production`, or `both`. It first checks Windows CEF persistence, then builds
and verifies the selected x64 installers on `windows-2025`. Each release test
runs the packaged setup executable, checks the installed build hash, then
reopens the installed app twice and checks encrypted database persistence.
The GitHub repository
variables `SENTRY_ELECTROBUN_STAGING_DSN` and
`SENTRY_ELECTROBUN_PRODUCTION_DSN` contain the public desktop DSNs, and
`TRANSPARENCY_TRUST_MANIFEST_STAGING_JSON` /
`TRANSPARENCY_TRUST_MANIFEST_PRODUCTION_JSON` hold the optional tier-scoped
Gate 3 transparency trust manifests (macOS and Linux releases read
`BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON` from `.secrets/<tier>`). When a
tier's manifest variable is unset, the build succeeds with proof enforcement
off. No R2 credentials or Sentry upload token are needed on the runner. Release
jobs build a committed source archive and stage source maps separately, like the
Linux container.

Push the commit first, then dispatch from the Actions UI, or use:

```sh
./scripts/release/windowsRelease.sh build staging
./scripts/release/windowsRelease.sh build production
# Or build both tiers at one pushed ref:
gh workflow run electrobun-windows.yml --ref YOUR_BRANCH -f tier=both
gh run list --workflow electrobun-windows.yml --event workflow_dispatch
```

Download the `tearleads-windows-<tier>-<commit>` artifact from the completed
run's Actions page, or use the local helper with its numeric run ID:

```sh
./scripts/release/windowsRelease.sh download staging RUN_ID
./scripts/release/windowsRelease.sh upload staging RUN_ID
./scripts/release/windowsRelease.sh upload production RUN_ID
```

Both helpers require a clean checkout at exactly the run's commit. They check
that the run was a successful manual invocation of the Windows workflow, then
verify the artifact's tier, target, commit, and all payload checksums. Packages
are saved under `build/win-x64/<tier>/<commit>/` in this package. Upload mode
loads the tier's local `.secrets/<tier>/`, downloads and uploads the matching
source maps to Sentry, and only then publishes immutable ZIP/checksum/update
payloads to the same downloads buckets as macOS and Linux. Discovery uses
`<channel>-win-x64-download.json` and `<channel>-win-x64-update.json`.

Actions artifacts expire after 14 days; publish or download them before then.
The Windows ZIP contains the setup executable and its adjacent hidden payload;
extract everything before running setup. The Windows installers are unsigned.

After publishing, refresh the website's build-time links:

```sh
./scripts/deploy/deployStagingWebsite.sh --skip-terraform
./scripts/deploy/deployProductionWebsite.sh --skip-terraform
```

The homepage resolves the tier's Windows manifest alongside macOS and Linux.
An unavailable or invalid Windows manifest hides that download rather than
inventing an installer URL. `/downloads/windows` explains extraction and checksum
verification.

[file-1]: ../../scripts/keychain/authorizeCodesignPartitionList.sh
