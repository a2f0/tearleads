import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const library = join(import.meta.dir, "mobileRustToolchain.sh");

// Lists STUB_TARGETS as the installed targets and logs every call.
const RUSTUP_STUB = `#!/bin/sh
printf 'rustup %s\\n' "$*" >> "$STUB_LOG"
if [ "$1 $2" = "target list" ]; then
  [ -z "\${STUB_LIST_FAIL:-}" ] || exit 4
  printf '%s\\n' $STUB_TARGETS
  exit 0
fi
[ -z "\${STUB_RUSTUP_FAIL:-}" ] || exit 3
`;

// Installs an executable cargo-ndk under STUB_MISE_DIR (unless told to fail or
// to install nothing) and reports that directory as the tool's location.
const MISE_STUB = `#!/bin/sh
printf 'mise %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  install)
    [ -z "\${STUB_MISE_FAIL:-}" ] || exit 5
    [ -z "\${STUB_MISE_EMPTY:-}" ] || exit 0
    mkdir -p "$STUB_MISE_DIR/bin"
    printf '#!/bin/sh\\n' > "$STUB_MISE_DIR/bin/cargo-ndk"
    chmod +x "$STUB_MISE_DIR/bin/cargo-ndk"
    ;;
  where) printf '%s\\n' "$STUB_MISE_DIR" ;;
esac
`;

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly bin: string;
  readonly mise: string;
  readonly log: string;
}

type Tool = "rustup" | "mise" | "cargo-ndk";

/** A PATH holding only the tools the helper uses, plus the chosen stubs. */
function fixture(tools: readonly Tool[]): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mobile-rust-")));
  temporary.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["chmod", "grep", "mkdir"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`${tool} is not on PATH`);
    symlinkSync(path, join(bin, tool));
  }
  const stubs: Record<Tool, string> = {
    rustup: RUSTUP_STUB,
    mise: MISE_STUB,
    "cargo-ndk": "#!/bin/sh\n",
  };
  for (const tool of tools) {
    writeFileSync(join(bin, tool), stubs[tool]);
    chmodSync(join(bin, tool), 0o755);
  }
  return { bin, mise: join(root, "mise"), log: join(root, "stub.log") };
}

/**
 * Runs the helper under `set -eu` as a plain statement, as the release
 * wrappers do, then reports where the same shell now finds cargo-ndk.
 */
function ensure(
  setup: Fixture,
  platform: string,
  env: Record<string, string> = {},
) {
  const result = Bun.spawnSync({
    cmd: [
      "/bin/sh",
      "-c",
      `set -eu\n. "${library}"\nensure_mobile_rust_toolchain "$1"\necho "cargo-ndk: $(command -v cargo-ndk || true)"`,
      "sh",
      platform,
    ],
    env: {
      PATH: setup.bin,
      STUB_LOG: setup.log,
      STUB_MISE_DIR: setup.mise,
      STUB_TARGETS:
        "aarch64-apple-darwin aarch64-linux-android x86_64-linux-android",
      ...env,
    },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function stubCalls({ log }: Fixture): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

test("a provisioned Android toolchain changes nothing", () => {
  const setup = fixture(["rustup", "mise", "cargo-ndk"]);

  const result = ensure(setup, "android");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toBe(`cargo-ndk: ${setup.bin}/cargo-ndk\n`);
  expect(stubCalls(setup)).toEqual(["rustup target list --installed"]);
});

test("only the missing Android target is added", () => {
  const setup = fixture(["rustup", "cargo-ndk"]);

  const result = ensure(setup, "android", {
    STUB_TARGETS: "aarch64-apple-darwin aarch64-linux-android",
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toStartWith(
    "Adding Rust targets: x86_64-linux-android\n",
  );
  expect(stubCalls(setup)).toEqual([
    "rustup target list --installed",
    "rustup target add x86_64-linux-android",
  ]);
});

test("iOS adds its simulator and device targets and never needs cargo-ndk", () => {
  const setup = fixture(["rustup", "mise"]);

  const result = ensure(setup, "ios");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(stubCalls(setup)).toEqual([
    "rustup target list --installed",
    "rustup target add aarch64-apple-ios aarch64-apple-ios-sim",
  ]);
});

test("mise installs the pinned cargo-ndk and puts it on PATH", () => {
  const setup = fixture(["rustup", "mise"]);

  const result = ensure(setup, "android");
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toEndWith(`cargo-ndk: ${setup.mise}/bin/cargo-ndk\n`);
  expect(stubCalls(setup)).toEqual([
    "rustup target list --installed",
    "mise install cargo:cargo-ndk",
    "mise where cargo:cargo-ndk",
  ]);
});

test("without cargo-ndk or mise, Android fails with the setup hint", () => {
  const setup = fixture(["rustup"]);

  const result = ensure(setup, "android");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "cargo-ndk is unavailable. Run `mise install` from the repo root.",
  );
});

test("a failed target install fails the caller", () => {
  const setup = fixture(["rustup", "cargo-ndk"]);

  const result = ensure(setup, "ios", { STUB_RUSTUP_FAIL: "1" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("cargo-ndk:");
});

test("a failed target listing fails the caller", () => {
  const setup = fixture(["rustup", "cargo-ndk"]);

  const result = ensure(setup, "android", { STUB_LIST_FAIL: "1" });
  expect(result.exitCode).toBe(1);
  expect(stubCalls(setup)).toEqual(["rustup target list --installed"]);
});

test("a failed cargo-ndk install fails Android", () => {
  const setup = fixture(["rustup", "mise"]);

  const result = ensure(setup, "android", { STUB_MISE_FAIL: "1" });
  expect(result.exitCode).toBe(1);
  expect(stubCalls(setup)).toEqual([
    "rustup target list --installed",
    "mise install cargo:cargo-ndk",
  ]);
});

test("a mise install without a cargo-ndk binary fails Android", () => {
  const setup = fixture(["rustup", "mise"]);

  const result = ensure(setup, "android", { STUB_MISE_EMPTY: "1" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(`${setup.mise}/bin lacks it`);
});

test("without rustup or with an unknown platform it fails", () => {
  const noRustup = ensure(fixture([]), "android");
  expect(noRustup.exitCode).toBe(1);
  expect(noRustup.stderr).toContain("rustup is unavailable");
  const unknown = ensure(fixture(["rustup"]), "windows");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain("unknown mobile platform: windows");
});
