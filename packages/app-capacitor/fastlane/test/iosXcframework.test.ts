import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { requireRubyBundle } from "./support/requireRubyBundle";

const packageRoot = resolve(import.meta.dir, "../..");
const libDir = resolve(import.meta.dir, "../lib");
const iosAppDir = resolve(packageRoot, "ios/App");
const scratch = await mkdtemp(join(tmpdir(), "ios-xcframework-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

// `otool -l` output for a static library: a Rust object that records its
// minimum iOS in LC_VERSION_MIN_IPHONEOS and a C object that uses
// LC_BUILD_VERSION, as cc-rs leaves it without IPHONEOS_DEPLOYMENT_TARGET.
function otoolOutput(cObjectMinimum: string) {
  return `Archive : ios-arm64/libtearleads_native.a
ios-arm64/libtearleads_native.a(tearleads_native.cgu.0.rcgu.o):
Load command 0
      cmd LC_SEGMENT_64
  cmdsize 1032
Load command 1
      cmd LC_VERSION_MIN_IPHONEOS
  cmdsize 16
  version 10.0
      sdk n/a
ios-arm64/libtearleads_native.a(2ee784a58d825c67-sqlite3mc_amalgamation.o):
Load command 0
      cmd LC_SEGMENT_64
  cmdsize 1032
Load command 1
      cmd LC_BUILD_VERSION
  cmdsize 24
 platform 2
    minos ${cObjectMinimum}
      sdk 27.2
   ntools 0
`;
}

/** Runs body with the fastlane lib loaded; it prints one JSON value. */
async function runRuby(body: string, args: string[] = []) {
  await requireRubyBundle();
  const script = [
    'require "json"',
    `require ${JSON.stringify(join(libDir, "native_rust_bundle.rb"))}`,
    body,
  ].join("\n");
  const child = Bun.spawn(["bundle", "exec", "ruby", "-e", script, ...args], {
    cwd: packageRoot,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  return JSON.parse(stdout);
}

const verifyLibraryScript = `
reader = ->(_path) { ARGV.fetch(0) }
begin
  IosMinimumOs.verify_library!("lib.a", ARGV.fetch(1), otool_reader: reader)
  puts JSON.generate("ok")
rescue IosMinimumOs::Error => e
  puts JSON.generate(e.message)
end
`;

test("an object built for a newer iOS than the App fails with its name", async () => {
  const message = await runRuby(verifyLibraryScript, [
    otoolOutput("27.2"),
    "18.0",
  ]);

  expect(message).toBe(
    "lib.a has objects built for a newer iOS than the App's 18.0: " +
      "2ee784a58d825c67-sqlite3mc_amalgamation.o (27.2)",
  );
});

test("objects built for the App's iOS or older pass", async () => {
  for (const minimum of ["18.0", "17.4"]) {
    expect(
      await runRuby(verifyLibraryScript, [otoolOutput(minimum), "18.0"]),
    ).toBe("ok");
  }
});

test("versions compare numerically, not as text", async () => {
  expect(
    await runRuby(verifyLibraryScript, [otoolOutput("18.10"), "18.9"]),
  ).toContain("(18.10)");
});

test("output without a minimum iOS fails instead of passing", async () => {
  const message = await runRuby(verifyLibraryScript, [
    "Archive : lib.a\nlib.a(empty.o):\nLoad command 0\n      cmd LC_SEGMENT_64\n",
    "18.0",
  ]);

  expect(message).toBe("Found no minimum iOS version in lib.a");
});

async function xcframework(name: string, slices: Record<string, string>) {
  const root = join(scratch, name, "TearleadsNative.xcframework");
  for (const [slice, contents] of Object.entries(slices)) {
    await mkdir(join(root, slice), { recursive: true });
    await Bun.write(join(root, slice, "libtearleads_native.a"), contents);
  }
  if (Object.keys(slices).length > 0) {
    await Bun.write(join(root, "Info.plist"), "<plist/>");
  }
  return root;
}

// Reads ARGV[1] as the simulator slice's otool output and ARGV[2] as the
// device slice's, then verifies the xcframework at ARGV[0].
const verifyXcframeworkScript = `
reader = ->(path) { path.include?("simulator") ? ARGV.fetch(1) : ARGV.fetch(2) }
begin
  NativeRustBundle.verify_ios_xcframework!(ARGV.fetch(0), minimum_ios: "18.0", otool_reader: reader)
  puts JSON.generate("ok")
rescue NativeRustBundle::VerificationError => e
  puts JSON.generate(e.message)
end
`;

function verifyXcframework(path: string, simulator = "18.0", device = "18.0") {
  return runRuby(verifyXcframeworkScript, [
    path,
    otoolOutput(simulator),
    otoolOutput(device),
  ]);
}

test("the xcframework needs both slices and its Info.plist", async () => {
  const both = { "ios-arm64": "arm64", "ios-arm64-simulator": "sim" };
  expect(await verifyXcframework(await xcframework("valid", both))).toBe("ok");
  expect(await verifyXcframework(join(scratch, "absent"))).toContain(
    "TearleadsNative.xcframework was not built",
  );

  const noPlist = await xcframework("no-plist", {});
  await mkdir(join(noPlist, "ios-arm64"), { recursive: true });
  expect(await verifyXcframework(noPlist)).toContain("missing Info.plist");

  const emptySlice = await xcframework("empty", { ...both, "ios-arm64": "" });
  const message = await verifyXcframework(emptySlice);
  expect(message).toContain("missing required static libraries");
  expect(message).toContain("ios-arm64/libtearleads_native.a");
});

test("the xcframework check names the slice and how to rebuild", async () => {
  const path = await xcframework("newer", {
    "ios-arm64": "arm64",
    "ios-arm64-simulator": "sim",
  });
  const message = await verifyXcframework(path, "27.2");

  expect(message).toStartWith(
    `${join(path, "ios-arm64-simulator/libtearleads_native.a")} has objects`,
  );
  expect(message).toEndWith(
    "(27.2). Rebuild with IPHONEOS_DEPLOYMENT_TARGET=18.0.",
  );
});

test("the App target's deployment target matches Capacitor's package platform", async () => {
  const targets = await runRuby(
    `
project = ARGV.fetch(0)
puts JSON.generate(%w[Release Release-Staging].to_h do |configuration|
  [configuration, IosMinimumOs.app_deployment_target(project, "App", configuration)]
end)
`,
    [join(iosAppDir, "App.xcodeproj")],
  );
  // The patched Capacitor CLI writes the App target's deployment target here.
  const packageSwift = await readFile(
    join(iosAppDir, "CapApp-SPM/Package.swift"),
    "utf8",
  );
  const platform = packageSwift.match(/\.iOS\("([\d.]+)"\)/)?.[1];

  expect(platform).toBeDefined();
  expect(targets).toEqual({ Release: platform, "Release-Staging": platform });
});

test("a missing target fails with the project path", async () => {
  const projectPath = join(iosAppDir, "App.xcodeproj");
  const message = await runRuby(
    `
begin
  IosMinimumOs.app_deployment_target(ARGV.fetch(0), "Missing", "Release")
rescue IosMinimumOs::Error => e
  puts JSON.generate(e.message)
end
`,
    [projectPath],
  );

  expect(message).toBe(`${projectPath} has no Missing target`);
});
