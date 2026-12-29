# Ecosystem Compatibility Notes

Verify whether each version-bound caveat below still applies to the target
release before keeping or dropping a workaround.

## Runtimes, compilers, and JS/TS tooling

Check developer tools' own dependencies too: a compiler release without its old
programmatic API may break test/lint runners that import it even when `tsc` passes.

- **Bun 1.5+**: check behavioral shifts observed from Bun 1.5.0: `Bun.serve()`
  and `Bun.build` default to production mode and newer CSS targets (compare
  built output before and after, check `cssTarget`, and confirm emitted CSS
  source maps do not break packaging steps expecting one map); `spyOn` copies
  the original function's own properties (which can fool property-based wrapper
  guards); `.rejects` and `.resolves` require `await`; re-mocking an
  already-loaded module with `mock.module()` can misbehave (see
  [oven-sh/bun#51349](https://github.com/oven-sh/bun/issues/51349));
  `Bun.spawnSync(...).exitCode` can be `null` (handle `null` instead of casting
  it away); and client `WebSocket` `close` fires on connection drop rather than
  on receiving a close frame (watch local Workers runtime tests, which can stall
  waiting for disconnect).
- **TypeScript 7.1+**: check programmatic compiler-API consumers before bumping
  (observed on TypeScript 7.1.2): `typescript/sync` crashes under Bun (see
  [oven-sh/bun#39747](https://github.com/oven-sh/bun/issues/39747); use
  `typescript/async` or run compiler-API tooling such as `dependency-cruiser`
  under Node); Astro projects typecheck with `@astrojs/ts-content-mapper` and
  `tsc --runExternalCode` rather than `@astrojs/check`; and verify
  schema/codegen tools (such as `openapi-typescript`) support TypeScript 6 or 7
  before upgrading a workspace package.

## Mobile and native toolchains

For React Native, use its version-specific upgrade guide/template diffs and
repository upgrade skills. Couple React and its renderer, native modules,
Metro/Babel, CLI, codegen, Hermes/New Architecture, CocoaPods/Bundler/Ruby,
Xcode/iOS deployment targets, and Android Gradle/AGP/Kotlin/JDK/SDK/NDK. For Expo,
use the chosen SDK's supported React Native/dependency matrix and its dependency
checks. Do not independently update framework-managed pods or generated native
files; use the framework's regeneration workflow and prove iOS/Android builds.
Permissive peer ranges alone do not prove native renderer or toolchain compatibility;
check the framework's actual supported versions and native implementation. An
unavailable native toolchain is a reported validation limit; do not claim the
group verified. See [React Native upgrading](https://reactnative.dev/docs/upgrading).

For Capacitor 9+ upgrades, pass `CAP_TELEMETRY_DISABLED=1` on `cap` commands
without changing machine-wide settings. Gitignore `ios/App/CapApp-SPM/symlinks`
and exclude it from formatters, linters, and review: `cap sync` creates symlinks
into `node_modules` that fail review and allow fixers to edit installed packages.
Rerun `cap sync` after dependency installs that change plugins. Verify Android
edge-to-edge bar icon contrast across all four `(app light/dark) x (system
light/dark)` pairs and across live theme changes — avoiding calls such as
`EdgeToEdge.enable` that overwrite app-chosen bar icon styles on configuration
change — and check iOS SwiftUI safe-area keyboard behavior. On disposable
`-read-only` Android emulators started for the test run, disable
`com.android.vending` (`adb -s <serial> shell pm disable-user --user 0
com.android.vending`) beforehand to prevent mid-test WebView auto-update kills.

## Ruby gems and Python/uv

For Ruby/Bundler upgrades, prefer targeted named gem updates
(`bundle update --conservative <gem>`) over unscoped `bundle update` so shared
dependencies stay unchanged unless required. Verify plist and XML serialization
compatibility when upgrading XML parsers (for example, `rexml` 3.4.5+ breaking
`CFPropertyList` 3.0.8 plist writes; recheck when updating either gem). Check
native-tooling security floors alongside test-stub coverage: from `fastlane`
2.242.0, keychain helpers call the `security` gem directly, so tests must stub
`Security::Command.run` (not only shell helpers) and must never touch the
machine's real keychain or signing identities.

JavaScript audits (such as `bun audit`) do not inspect `Gemfile.lock` or
`uv.lock`, and lockfile audits alone miss Ruby's built-in default gems
(`Gem.default_specifications_dir`): upgrading a gem (such as `rdoc`) can drop a
dependency (such as `psych`) from `Gemfile.lock`, causing Ruby to silently load
an unpatched built-in copy. Audit both `Gemfile.lock` and unlocked built-in
default gems against `ruby-advisory-db` using the repository's pinned Ruby, and
pin affected built-in gems in `Gemfile` with a documented removal condition once
the pinned Ruby bundles the fixed version.

For Python/`uv` lockfiles, run `uv audit --locked` across every supported target
platform and check controller and linter Python version ceilings (such as
`ansible-lint`) before bumping `.python-version`.
