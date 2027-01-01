import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  r2ReleaseAmbientCredentials,
  r2ReleaseCredentialProbe,
  r2ReleaseStorageStub,
} from "./r2Release.testUtils";
import {
  copyElectrobunScripts,
  fixtureGit,
  readLogLines,
  spawnAndCapture,
  strippedGitEnv,
  writeExecutables,
  writeWindowsReleaseBundle,
} from "./releaseFixtures.testUtils";

const ghStub = `import { appendFileSync, cpSync, mkdirSync } from "node:fs";
const args = process.argv.slice(2);
const { WINDOWS_TEST_LOG: log, WINDOWS_TEST_COMMIT: commit, WINDOWS_TEST_FAILURE: failure, WINDOWS_TEST_ROOT: root } = process.env;
appendFileSync(log, "gh " + args.join(" ") + "\\n");
if (args[0] === "repo") console.log("fixture/windows");
else if (args[0] === "api") {
  if (args[1].includes("git/ref/heads")) console.log(JSON.stringify({ object: { sha: failure === "unpushed" ? "b".repeat(40) : commit } }));
  else console.log(JSON.stringify({ event: failure === "wrong-event" ? "pull_request" : "workflow_dispatch", conclusion: failure === "failed-run" ? "failure" : "success", head_sha: failure === "wrong-commit" ? "b".repeat(40) : commit, path: failure === "wrong-workflow" ? ".github/workflows/ci.yml" : ".github/workflows/electrobun-windows.yml" }));
} else if (args[0] === "workflow") {
  if (args[args.indexOf("--ref") + 1] !== "release/fixture") process.exit(8);
} else if (args[0] === "run" && args[1] === "download") {
  const maps = args[args.indexOf("--name") + 1].includes("-maps-");
  if ((!maps && failure === "missing-artifact") || (maps && failure === "missing-maps")) process.exit(9);
  const destination = args[args.indexOf("--dir") + 1];
  mkdirSync(destination, { recursive: true });
  if (maps) await Bun.write(destination + "/fixture", "maps");
  else cpSync(root + "/fixture-artifacts", destination, { recursive: true });
} else process.exit(7);
`;

const sentryStub = `import { appendFileSync } from "node:fs";
export async function runDeferredSourceMapUpload(options) {
  const { WINDOWS_TEST_LOG: log, WINDOWS_TEST_COMMIT: commit, WINDOWS_TEST_FAILURE: failure } = process.env;
  if (process.env.SENTRY_AUTH_TOKEN) throw new Error("Upload token leaked to the child environment");
  if (options.commit !== commit || options.target !== "win-x64" || !await Bun.file(options.stagingDir + "/fixture").exists()) throw new Error("Wrong source maps");
  appendFileSync(log, "sentry " + options.tier + " " + options.target + "\\n");
  if (failure === "sentry") throw new Error("Sentry upload failed");
}
`;

export async function runWindowsRelease(
  action: string,
  tier: string,
  failure = "",
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "windows-cli-test-")),
  );
  const { PATH: inheritedPath } = process.env;
  const env = strippedGitEnv();
  try {
    await copyElectrobunScripts(root, [
      "releaseWindows.ts",
      "publishWindowsRelease.ts",
      "publishDesktopRelease.ts",
      "desktopReleaseStorage.ts",
      "windowsReleaseArtifacts.ts",
      "sentry/sentryReleaseSource.ts",
    ]);
    await writeExecutables(
      root,
      {
        "packages/app-electrobun/scripts/uploadDeferredSourceMaps.ts":
          sentryStub,
        "packages/app-electrobun/scripts/sentry/sentryCliUpload.ts":
          "export const hostedSentryEndpoint = {};\n",
        "scripts/release/windowsRelease.sh": await Bun.file(
          resolve(
            import.meta.dirname,
            "../../../../scripts/release/windowsRelease.sh",
          ),
        ).text(),
        "terraform/scripts/run-downloads-stack.sh": r2ReleaseStorageStub,
        "terraform/scripts/common.sh":
          "load_secrets_env() { export SENTRY_AUTH_TOKEN=fixture-token; }\nvalidate_tf_state_env() { :; }\n",
        ".gitignore":
          "node_modules/\nbin/\nfixture-artifacts/\ncalls.log\npackages/app-electrobun/build/\n",
      },
      false,
    );
    await symlink(
      resolve(import.meta.dirname, "../../node_modules"),
      join(root, "node_modules"),
    );
    fixtureGit(root, "init", "-q", "-b", "release/fixture");
    fixtureGit(root, "add", ".");
    fixtureGit(root, "commit", "-qm", "fixture");
    const commit = fixtureGit(root, "rev-parse", "HEAD");
    await writeExecutables(
      root,
      {
        "bin/gh.ts": ghStub,
        "bin/gh":
          '#!/bin/sh\nexec "$WINDOWS_TEST_BUN" "$WINDOWS_TEST_ROOT/bin/gh.ts" "$@"\n',
        "bin/aws": `#!/bin/sh\n${r2ReleaseCredentialProbe}\nprintf "aws %s\\n" "$*" >> "$WINDOWS_TEST_LOG"\n`,
      },
      false,
    );
    await symlink(process.execPath, join(root, "bin/bun"));
    const artifacts = join(root, "fixture-artifacts");
    const names = await writeWindowsReleaseBundle({
      dir: artifacts,
      tier,
      commit,
      manifestTier: failure === "wrong-tier" ? "foreign" : tier,
    });
    if (failure === "corrupt-artifact")
      await Bun.write(join(artifacts, names.installer), "tampered");
    const log = join(root, "calls.log");
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await spawnAndCapture(
      [
        "bash",
        join(root, "scripts/release/windowsRelease.sh"),
        action,
        tier,
        ...(action === "build" ? [] : ["123"]),
      ],
      {
        cwd: root,
        env: {
          ...r2ReleaseAmbientCredentials,
          ...env,
          PATH: `${root}/bin:${inheritedPath}`,
          WINDOWS_TEST_ROOT: root,
          WINDOWS_TEST_LOG: log,
          WINDOWS_TEST_COMMIT: commit,
          WINDOWS_TEST_FAILURE: failure,
          WINDOWS_TEST_BUN: process.execPath,
        },
      },
    );
    return {
      code,
      output: stdout + stderr,
      calls: await readLogLines(log),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
