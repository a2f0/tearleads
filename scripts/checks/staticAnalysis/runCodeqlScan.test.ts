import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fixture } from "./fixture.testUtils";

const scriptPath = resolve(import.meta.dir, "../runCodeqlScan.sh");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const STUB_CODEQL = `#!/bin/sh
set -eu
case "$1 $2" in
  "version --format=json") printf '{"version":"2.20.0"}\\n' ;;
  "resolve packs") printf '{"packs":[]}\\n' ;;
  "resolve queries") printf '{"queries":[]}\\n' ;;
  "database create")
    [ -z "\${STUB_FAIL_EXTRACT:-}" ] || { echo "extract boom" >&2; exit 2; }
    mkdir -p "$3"
    ;;
  "database analyze")
    [ -z "\${STUB_FAIL_ANALYZE:-}" ] || { echo "analyze boom" >&2; exit 3; }
    out=""
    for arg in "$@"; do
      case "$arg" in
        --output=*) out=\${arg#--output=} ;;
      esac
    done
    printf '{"runs":[]}\\n' > "$out"
    ;;
  *) echo "unexpected args: $*" >&2; exit 9 ;;
esac
`;

function makeSandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "codeql-scan-test-")));
  tempDirs.push(base);
  const home = join(base, "home");
  const caller = join(base, "caller");
  mkdirSync(home, { recursive: true });
  mkdirSync(caller, { recursive: true });
  const repo = fixture(base);
  repo.write("index.ts", "export const ok = true;\n");
  const sha = repo.commit();
  return { base, home, caller, repo, sha };
}

function installBundle(home: string, version: string): string {
  const bin = join(home, `.local/share/codeql/${version}/codeql/codeql`);
  mkdirSync(resolve(bin, ".."), { recursive: true });
  writeFileSync(bin, STUB_CODEQL);
  chmodSync(bin, 0o755);
  return bin;
}

function runScan(
  cwd: string,
  env: Record<string, string>,
): { exitCode: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["sh", scriptPath], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("resolves single bundle, fails when missing or ambiguous, and handles relative reports dir outside checkout", () => {
  const box = makeSandbox();
  const baseEnv = {
    HOME: box.home,
    SCAN_ROOT: box.repo.cwd,
    CODEQL_REPORTS_DIR: "rel-reports",
  };

  const missing = runScan(box.caller, baseEnv);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain("CodeQL CLI not found");

  installBundle(box.home, "2.20.0");
  const ok = runScan(box.caller, baseEnv);
  expect(ok.exitCode, ok.stderr).toBe(0);
  const match = /^CodeQL artifacts: (.+)$/m.exec(ok.stdout);
  expect(match?.[1]).toBeDefined();
  const scanDir = match?.[1] ?? "";
  expect(scanDir.startsWith(join(box.caller, "rel-reports"))).toBe(true);
  expect(readFileSync(join(scanDir, "commit.txt"), "utf8").trim()).toBe(
    box.sha,
  );
  expect(existsSync(join(scanDir, "results.sarif"))).toBe(true);
  expect(existsSync(join(scanDir, "timing.txt"))).toBe(true);

  installBundle(box.home, "2.21.0");
  const ambiguous = runScan(box.caller, baseEnv);
  expect(ambiguous.exitCode).toBe(1);
  expect(ambiguous.stderr).toContain("Multiple CodeQL bundles found");
});

test("rejects reports directory inside the repository checkout", () => {
  const box = makeSandbox();
  const cli = installBundle(box.home, "2.20.0");
  const inside = join(box.repo.cwd, "codeql-out");
  const result = runScan(box.repo.cwd, {
    HOME: box.home,
    SCAN_ROOT: box.repo.cwd,
    CODEQL_CLI: cli,
    CODEQL_REPORTS_DIR: "codeql-out",
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("must be outside the repository checkout");
  expect(existsSync(inside)).toBe(false);
});

test("reports extraction and analysis failures while preserving logs", () => {
  const box = makeSandbox();
  const cli = installBundle(box.home, "2.20.0");
  const reports = join(box.base, "reports");

  for (const [flag, boom, stage] of [
    ["STUB_FAIL_EXTRACT", "extract boom", "Extraction failed; artifacts:"],
    ["STUB_FAIL_ANALYZE", "analyze boom", "Analysis failed; artifacts:"],
  ] as const) {
    const fail = runScan(box.caller, {
      HOME: box.home,
      SCAN_ROOT: box.repo.cwd,
      CODEQL_CLI: cli,
      CODEQL_REPORTS_DIR: reports,
      [flag]: "1",
    });
    expect(fail.exitCode, flag).toBe(1);
    expect(fail.stderr, flag).toContain(boom);
    expect(fail.stderr, flag).toContain(stage);
  }
});
