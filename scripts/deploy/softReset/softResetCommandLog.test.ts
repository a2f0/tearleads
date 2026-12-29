import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLocalTailEnv,
  formatCommandFailure,
  formatCommandSummary,
  readBoundedTail,
} from "./softResetCommandLog";

test("formatCommandSummary redacts psql SQL and aws endpoints while keeping git flags", () => {
  const cases: readonly (readonly [readonly string[], string])[] = [
    [["bun", "run", "build:runtime"], "bun run build:runtime"],
    [
      ["git", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"],
      "git -c core.fsmonitor=false rev-parse HEAD",
    ],
    [
      ["psql", "-X", "-w", "-c", "SELECT count(*) FROM public.users"],
      "psql -X -w -c <sql>",
    ],
    [
      [
        "aws",
        "--endpoint-url",
        "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com",
        "s3api",
        "list-objects-v2",
      ],
      "aws --endpoint-url <endpoint> s3api list-objects-v2",
    ],
    [
      [
        "aws",
        "--endpoint-url=https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com",
        "s3api",
      ],
      "aws --endpoint-url=<endpoint> s3api",
    ],
    [
      ["curl", "--write-out", "\n%{http_code}", "https://x"],
      'curl --write-out "\\n%{http_code}" https://x',
    ],
  ];
  for (const [args, expected] of cases) {
    expect(formatCommandSummary(args)).toBe(expected);
  }
  const longSummary = formatCommandSummary(["tool", "a".repeat(200)]);
  expect(longSummary.length).toBe(160);
  expect(longSummary.endsWith("...")).toBe(true);
});

test("buildLocalTailEnv keeps build vars and strips inherited credentials", () => {
  const entries: readonly (readonly [string, string])[] = [
    ["PATH", "/usr/bin"],
    ["HOME", "/tmp/home"],
    ["TMPDIR", "/tmp/run"],
    ["CARGO_HOME", "/tmp/cargo"],
    ["CARGO_REGISTRY_TOKEN", "SECRET_CARGO_TOKEN"],
    ["BUN_AUTH_TOKEN", "SECRET_BUN_TOKEN"],
    ["CLOUDFLARE_API_TOKEN", "SECRET_CF_TOKEN"],
    ["PLANETSCALE_SERVICE_TOKEN", "SECRET_PS_TOKEN"],
    ["STRIPE_SECRET_KEY", "SECRET_STRIPE"],
    ["SENTRY_AUTH_TOKEN", "SECRET_SENTRY"],
    ["TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES", "2420000"],
    ["TEARLEADS_TEARDOWN_TIER", "prod"],
  ];
  const filtered = buildLocalTailEnv(Object.fromEntries(entries));
  expect(Object.keys(filtered).sort()).toEqual([
    "CARGO_HOME",
    "HOME",
    "PATH",
    "TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES",
    "TMPDIR",
  ]);
  const { TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES: budget } = filtered;
  expect(budget).toBe("2420000");
});

test("readBoundedTail bounds lines and bytes and strips ANSI escape sequences", () => {
  const dir = mkdtempSync(join(tmpdir(), "soft-reset-log-"));
  try {
    const empty = join(dir, "empty.log");
    writeFileSync(empty, "");
    expect(readBoundedTail(empty)).toEqual({
      text: "",
      sizeBytes: 0,
      shownLines: 0,
      truncated: false,
    });
    expect(readBoundedTail(join(dir, "missing.log")).sizeBytes).toBe(0);

    const ansi = join(dir, "ansi.log");
    const ansiInput =
      "\u001b[31merror:\u001b[0m \u001b(B\u001b]0;title\u0007\u009b32mbuild\u009b0m \u009d0;osc\u009c\u0085failed\r\n\u001b]0;unterminated\nproxy http://user:PROXY_CANARY@proxy.test and https://TOKEN_CANARY@reg.test\rline\n";
    writeFileSync(ansi, ansiInput);
    expect(readBoundedTail(ansi)).toEqual({
      text: "error: build failed\n\nproxy http://<redacted>@proxy.test and https://<redacted>@reg.test\nline",
      sizeBytes: Buffer.byteLength(ansiInput),
      shownLines: 4,
      truncated: false,
    });

    const manyLines = join(dir, "many.log");
    writeFileSync(
      manyLines,
      Array.from({ length: 60 }, (_, idx) => `line-${idx + 1}`).join("\n"),
    );
    const lineTail = readBoundedTail(manyLines, 5, 4096);
    expect(lineTail.truncated).toBe(true);
    expect(lineTail.shownLines).toBe(5);
    expect(lineTail.text).toBe("line-56\nline-57\nline-58\nline-59\nline-60");

    const huge = join(dir, "huge.log");
    const content = Array.from(
      { length: 200 },
      (_, idx) => `row-${String(idx).padStart(3, "0")}-${"x".repeat(40)}`,
    ).join("\n");
    writeFileSync(huge, `${content}\n`);
    const byteTail = readBoundedTail(huge, 40, 200);
    expect(byteTail.truncated).toBe(true);
    expect(byteTail.text).toContain("row-199-");
    expect(byteTail.text).not.toContain("row-000-");

    const singleGiant = join(dir, "single-giant.log");
    writeFileSync(singleGiant, `${"€".repeat(100)}END`);
    const giantTail = readBoundedTail(singleGiant, 40, 50);
    expect(giantTail.truncated).toBe(true);
    expect(giantTail.text.endsWith("END")).toBe(true);
    expect(giantTail.text.startsWith("\uFFFD")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatCommandFailure hides private output and prints bounded tails for local builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "soft-reset-fmt-"));
  try {
    const prefix = join(dir, "command-21");
    writeFileSync(`${prefix}.err`, "SECRET_CANARY stderr failure\n");
    writeFileSync(`${prefix}.out`, "SECRET_CANARY stdout failure\n");

    const cases = [
      {
        args: ["drop-postgres-owned.sh", "prod"],
        code: 9,
        visibility: "private" as const,
        includes: [
          "drop-postgres-owned.sh failed; exit code 9 (drop-postgres-owned.sh prod).",
          `stderr (29 B): ${prefix}.err`,
          `stdout (29 B): ${prefix}.out`,
        ],
        excludes: ["SECRET_CANARY", "--- stderr tail"],
      },
      {
        args: ["bun", "run", "build:runtime"],
        code: 1,
        visibility: "local-build-tail" as const,
        includes: [
          "bun failed; exit code 1 (bun run build:runtime).",
          "--- stderr tail (1 line) ---",
          "SECRET_CANARY stderr failure",
          "--- stdout tail (1 line) ---",
          "SECRET_CANARY stdout failure",
        ],
        excludes: [],
      },
    ];
    for (const entry of cases) {
      const message = formatCommandFailure({
        args: entry.args,
        code: entry.code,
        sequence: 21,
        prefix,
        visibility: entry.visibility,
      });
      for (const expected of entry.includes)
        expect(message).toContain(expected);
      for (const forbidden of entry.excludes)
        expect(message).not.toContain(forbidden);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
