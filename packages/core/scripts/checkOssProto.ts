import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { findForbiddenOssTerms } from "./checkOssBilling";

const BILLING_GENERATED_PREFIX = "tearleads/engine/billing/";
const ALLOWED_COMMERCIAL_SOURCE_FILES = new Set([
  "engineProtoBillingClients.ts",
]);
const BILLING_IMPORT_PATTERNS = [
  /["'][^"']*generated\/tearleads\/engine\/billing(?:\/|["'])/,
  /["'][^"']*engineProtoBillingClients(?:\.ts)?["']/,
];

function collectRelativeFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  };
  walk(rootDir);
  results.sort();
  return results;
}

function isOssCheckedSourceFile(
  relPath: string,
  allowedCommercialRelPaths: ReadonlySet<string>,
): boolean {
  return (
    relPath.endsWith(".ts") &&
    !relPath.startsWith("generated/") &&
    !relPath.endsWith(".test.ts") &&
    !relPath.endsWith(".testUtils.ts") &&
    !allowedCommercialRelPaths.has(relPath)
  );
}

/**
 * Checks that no non-test TypeScript source file outside the isolated
 * commercial billing entrypoint imports generated billing bindings or the
 * commercial billing client module.
 */
export function findBillingImportViolations(
  srcDir: string,
  allowedCommercialRelPaths: ReadonlySet<string> = ALLOWED_COMMERCIAL_SOURCE_FILES,
): string[] {
  const violations: string[] = [];
  for (const relPath of collectRelativeFiles(srcDir)) {
    if (!isOssCheckedSourceFile(relPath, allowedCommercialRelPaths)) {
      continue;
    }
    const content = readFileSync(join(srcDir, relPath), "utf8");
    for (const pattern of BILLING_IMPORT_PATTERNS) {
      if (pattern.test(content)) {
        violations.push(relPath);
        break;
      }
    }
  }
  return violations;
}

/**
 * Scans every non-test, non-generated OSS TypeScript source file outside the
 * isolated commercial billing entrypoint for commercial billing, Stripe, or
 * RevenueCat terms.
 */
export function findForbiddenOssSourceViolations(
  srcDir: string,
  allowedCommercialRelPaths: ReadonlySet<string> = ALLOWED_COMMERCIAL_SOURCE_FILES,
): Array<{ readonly relPath: string; readonly sample: string }> {
  const violations: Array<{
    readonly relPath: string;
    readonly sample: string;
  }> = [];
  for (const relPath of collectRelativeFiles(srcDir)) {
    if (!isOssCheckedSourceFile(relPath, allowedCommercialRelPaths)) {
      continue;
    }
    const bytes = new Uint8Array(readFileSync(join(srcDir, relPath)));
    const forbidden = findForbiddenOssTerms(bytes);
    if (forbidden.length > 0) {
      const sample = forbidden
        .slice(0, 3)
        .map((m) => `offset=${m.offset}: ${m.snippet}`)
        .join("; ");
      violations.push({ relPath, sample });
    }
  }
  return violations;
}

function verifyOssGeneratedFile(
  relPath: string,
  ossGeneratedDir: string,
  committedGeneratedDir: string,
): void {
  const ossBytes = new Uint8Array(readFileSync(join(ossGeneratedDir, relPath)));
  const forbidden = findForbiddenOssTerms(ossBytes);
  if (forbidden.length > 0) {
    const sample = forbidden
      .slice(0, 5)
      .map((m) => `offset=${m.offset}: ${m.snippet}`)
      .join("; ");
    throw new Error(
      `OSS generated file ${relPath} contains ${forbidden.length} forbidden commercial term(s): ${sample}`,
    );
  }
  const committedPath = join(committedGeneratedDir, relPath);
  if (!existsSync(committedPath)) {
    throw new Error(
      `OSS generated file ${relPath} has no matching committed file at ${committedPath}`,
    );
  }
  const committedBytes = new Uint8Array(readFileSync(committedPath));
  if (
    ossBytes.byteLength !== committedBytes.byteLength ||
    Buffer.compare(ossBytes, committedBytes) !== 0
  ) {
    throw new Error(
      `OSS generated file ${relPath} differs from committed src/generated/${relPath}; run generate:proto`,
    );
  }
}

/**
 * Verifies that an OSS-generated Protobuf TypeScript directory:
 * 1. Omits `tearleads/engine/billing/`,
 * 2. Contains zero commercial billing/Stripe/RevenueCat strings,
 * 3. Matches every non-billing file in `committedGeneratedDir` byte-for-byte.
 */
export function verifyOssGeneratedTree(
  ossGeneratedDir: string,
  committedGeneratedDir: string,
): { readonly checkedFiles: number } {
  const billingDir = join(ossGeneratedDir, "tearleads", "engine", "billing");
  if (existsSync(billingDir)) {
    throw new Error(
      `OSS proto generation unexpectedly emitted commercial billing directory: ${billingDir}`,
    );
  }

  const ossFiles = collectRelativeFiles(ossGeneratedDir);
  if (ossFiles.length === 0) {
    throw new Error(
      `OSS proto generation produced zero files in ${ossGeneratedDir}`,
    );
  }

  for (const relPath of ossFiles) {
    verifyOssGeneratedFile(relPath, ossGeneratedDir, committedGeneratedDir);
  }

  const ossSet = new Set(ossFiles);
  for (const committedRel of collectRelativeFiles(committedGeneratedDir)) {
    if (
      !committedRel.startsWith(BILLING_GENERATED_PREFIX) &&
      !ossSet.has(committedRel)
    ) {
      throw new Error(
        `Non-billing file src/generated/${committedRel} is missing from OSS proto generation`,
      );
    }
  }

  return { checkedFiles: ossFiles.length };
}

function runChecked(cwd: string, cmd: readonly string[], label: string): void {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stderr: "inherit",
    stdout: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${label} exited with code ${proc.exitCode}`);
  }
}

/**
 * Typechecks the entire non-test `@tearleads/core` TypeScript source tree
 * (excluding `engineProtoBillingClients.ts`) copied into an isolated directory
 * alongside the OSS-generated proto output where `tearleads/engine/billing/`
 * does not exist. Copying rather than symlinking guarantees `tsc` resolves
 * `./generated/...` strictly inside the billing-free tree.
 */
function typecheckOssCoreSource(
  pkgRoot: string,
  ossGeneratedDir: string,
  scratchRoot: string,
): void {
  const repoRoot = resolve(pkgRoot, "../..");
  const virtualPkg = join(scratchRoot, "packages", "core");
  const virtualSrc = join(virtualPkg, "src");
  mkdirSync(virtualSrc, { recursive: true });

  symlinkSync(
    join(repoRoot, "node_modules"),
    join(scratchRoot, "node_modules"),
  );
  copyFileSync(join(pkgRoot, "package.json"), join(virtualPkg, "package.json"));
  const pkgNodeModules = join(pkgRoot, "node_modules");
  if (existsSync(pkgNodeModules)) {
    symlinkSync(pkgNodeModules, join(virtualPkg, "node_modules"));
  }

  const realSrcDir = join(pkgRoot, "src");
  for (const relPath of collectRelativeFiles(realSrcDir)) {
    if (!isOssCheckedSourceFile(relPath, ALLOWED_COMMERCIAL_SOURCE_FILES)) {
      continue;
    }
    const targetPath = join(virtualSrc, relPath);
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(join(realSrcDir, relPath), targetPath);
  }
  for (const relPath of collectRelativeFiles(ossGeneratedDir)) {
    const targetPath = join(virtualSrc, "generated", relPath);
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(join(ossGeneratedDir, relPath), targetPath);
  }
  const avatarSlotsRel = "crates/tearleads-client/avatar-gallery-slots.json";
  const avatarSlotsTarget = join(virtualPkg, avatarSlotsRel);
  mkdirSync(dirname(avatarSlotsTarget), { recursive: true });
  copyFileSync(join(pkgRoot, avatarSlotsRel), avatarSlotsTarget);

  const tsconfigPath = join(virtualPkg, "tsconfig.oss.json");
  writeFileSync(
    tsconfigPath,
    JSON.stringify(
      {
        compilerOptions: {
          composite: false,
          noEmit: true,
        },
        extends: join(repoRoot, "tsconfig.base.json"),
        include: ["src", avatarSlotsRel],
      },
      null,
      2,
    ),
    "utf8",
  );

  const tscBin = join(repoRoot, "node_modules", ".bin", "tsc");
  runChecked(
    pkgRoot,
    [tscBin, "-p", tsconfigPath, "--noEmit", "--pretty", "false"],
    "OSS TypeScript compile check",
  );
}

function main(): void {
  const pkgRoot = resolve(import.meta.dir, "..");
  const srcDir = join(pkgRoot, "src");
  const committedGeneratedDir = join(srcDir, "generated");

  const violations = findBillingImportViolations(srcDir);
  if (violations.length > 0) {
    throw new Error(
      `Non-commercial source file(s) import commercial billing proto bindings: ${violations.join(", ")}`,
    );
  }
  const sourceTermViolations = findForbiddenOssSourceViolations(srcDir);
  if (sourceTermViolations.length > 0) {
    const details = sourceTermViolations
      .map((v) => `${v.relPath} (${v.sample})`)
      .join("\n  ");
    throw new Error(
      `Non-commercial source file(s) contain forbidden commercial billing/Stripe/RevenueCat terms:\n  ${details}`,
    );
  }

  const scratchRoot = mkdtempSync(join(tmpdir(), "tearleads-oss-proto-"));
  try {
    const bufOutRoot = join(scratchRoot, "buf-out");
    runChecked(
      pkgRoot,
      [
        "buf",
        "generate",
        "--exclude-path",
        "proto/tearleads/engine/billing",
        "--output",
        bufOutRoot,
      ],
      "buf generate (OSS profile)",
    );

    const ossGeneratedDir = join(bufOutRoot, "src", "generated");
    const { checkedFiles } = verifyOssGeneratedTree(
      ossGeneratedDir,
      committedGeneratedDir,
    );
    typecheckOssCoreSource(pkgRoot, ossGeneratedDir, scratchRoot);
    console.log(
      `OK OSS TS proto profile: ${checkedFiles} generated files verified (0 billing/Stripe/RevenueCat matches) and OSS source tree typechecks cleanly.`,
    );
  } finally {
    rmSync(scratchRoot, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  main();
}
