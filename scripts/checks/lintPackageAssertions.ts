import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import * as ts from "typescript/ast";
import { checkArguments } from "../lib/checkRoot";
import {
  parseSourceFile,
  type TypeScriptApi,
  withTypeScript,
} from "../lib/typescriptApi";

const packageRoot = "packages";
const skippedPackageNames = new Set(["test-utils"]);
const skippedPathParts = new Set(["test", "tests"]);

interface Violation {
  readonly column: number;
  readonly filePath: string;
  readonly line: number;
  readonly text: string;
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function relativePosixPath(from: string, to: string): string {
  return toPosixPath(relative(from, to));
}

async function listPackageSourceRoots(): Promise<string[]> {
  const entries = (await readdir(packageRoot, { withFileTypes: true })).sort(
    (left, right) => left.name.localeCompare(right.name),
  );

  return entries
    .filter(
      (entry) => entry.isDirectory() && !skippedPackageNames.has(entry.name),
    )
    .map((entry) => join(packageRoot, entry.name, "src"))
    .filter(existsSync);
}

async function listSourceFiles(sourceRoot: string): Promise<string[]> {
  const dirPath = sourceRoot;
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(dirPath, entry.name);
      const relativePath = relativePosixPath(sourceRoot, entryPath);
      const pathParts = relativePath.split("/");

      if (pathParts.some((part) => skippedPathParts.has(part))) {
        return [];
      }

      if (entry.isDirectory()) {
        return listSourceFiles(entryPath);
      }

      if (!/\.[cm]?tsx?$/.test(entry.name)) {
        return [];
      }

      if (/\.test\.[cm]?tsx?$/.test(entry.name)) {
        return [];
      }

      if (/testFixtures?\.[cm]?tsx?$/i.test(entry.name)) {
        return [];
      }

      return [entryPath];
    }),
  );

  return files.flat();
}

function isConstAssertion(
  sourceFile: ts.SourceFile,
  node: ts.AsExpression,
): boolean {
  return node.type.getText(sourceFile) === "const";
}

function collectViolations(
  filePath: string,
  sourceFile: ts.SourceFile,
): readonly Violation[] {
  const violations: Violation[] = [];

  function visit(node: ts.Node): void {
    if (ts.isAsExpression(node) && !isConstAssertion(sourceFile, node)) {
      const { character, line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      violations.push({
        column: character + 1,
        filePath,
        line: line + 1,
        text: node.getText(sourceFile),
      });
    }

    if (ts.isTypeAssertion(node)) {
      const { character, line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      violations.push({
        column: character + 1,
        filePath,
        line: line + 1,
        text: node.getText(sourceFile),
      });
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);
  return violations;
}

const trustedIdentityRawAdapter =
  "packages/client-sdk/src/data/trustedUserIdentity/apiAdapter.ts";
const trustedIdentityBrandGateways = new Set([
  "packages/client-sdk/src/data/trustedUserIdentity/service.ts",
  "packages/client-sdk/src/data/trustedUserIdentity/types.ts",
  "packages/client-sdk/src/data/trustedUserIdentity/pinnedIdentity.ts",
]);

function collectTrustedIdentityBoundaryViolations(
  filePath: string,
  sourceFile: ts.SourceFile,
): readonly Violation[] {
  const normalizedPath = toPosixPath(filePath);
  const isClientSdk = normalizedPath.includes("packages/client-sdk/src/");
  const isProductIdentityConsumer =
    isClientSdk || normalizedPath.includes("packages/app/src/");
  if (!isProductIdentityConsumer) {
    return [];
  }

  const violations: Violation[] = [];
  const forbiddenIdentifiers = new Set([
    ...(isClientSdk && !normalizedPath.endsWith(trustedIdentityRawAdapter)
      ? ["UserIdentityResponse", "OrganizationUserRecipient", "getUserIdentity"]
      : isClientSdk
        ? []
        : ["OrganizationUserRecipient"]),
    ...(trustedIdentityBrandGateways.has(normalizedPath)
      ? []
      : ["brandTrustedUserIdentity"]),
    "createMockApiTrustedUserIdentityResolver",
    "createTestTrustedUserIdentity",
    "createTestTrustedUserIdentityResolver",
    "trustedUserIdentityFromResponse",
  ]);

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && forbiddenIdentifiers.has(node.text)) {
      const { character, line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      violations.push({
        column: character + 1,
        filePath,
        line: line + 1,
        text: node.text,
      });
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
  return violations;
}

process.chdir(checkArguments().root);
const sourceRoots = await listPackageSourceRoots();
const sourceFiles = (
  await Promise.all(
    sourceRoots.map((sourceRoot) => listSourceFiles(sourceRoot)),
  )
).flat();

async function checkSourceFile(api: TypeScriptApi, filePath: string) {
  const sourceFile = await parseSourceFile(
    api,
    filePath,
    await readFile(filePath, "utf8"),
  );
  return {
    assertions: collectViolations(filePath, sourceFile),
    trustedIdentity: collectTrustedIdentityBoundaryViolations(
      filePath,
      sourceFile,
    ),
  };
}

const results = await withTypeScript((api) =>
  Promise.all(sourceFiles.map((filePath) => checkSourceFile(api, filePath))),
);
const violations = results.flatMap((result) => result.assertions);
const trustedIdentityBoundaryViolations = results.flatMap(
  (result) => result.trustedIdentity,
);

if (violations.length > 0) {
  console.error(
    "error package-no-type-assertions: production package sources must not contain TypeScript type assertions.",
  );
  for (const violation of violations) {
    const relativePath = relativePosixPath(process.cwd(), violation.filePath);
    console.error(
      `  ${relativePath}:${violation.line}:${violation.column} ${violation.text}`,
    );
  }
}

if (trustedIdentityBoundaryViolations.length > 0) {
  console.error(
    "error package-trusted-identity-boundary: raw remote identity contracts and the nominal trust-brand constructor are restricted to the trusted identity gateway; production source must not use test identity factories, and crypto mutation inputs must not expose OrganizationUserRecipient.",
  );
  for (const violation of trustedIdentityBoundaryViolations) {
    const relativePath = relativePosixPath(process.cwd(), violation.filePath);
    console.error(
      `  ${relativePath}:${violation.line}:${violation.column} ${violation.text}`,
    );
  }
}

if (violations.length > 0 || trustedIdentityBoundaryViolations.length > 0) {
  process.exit(1);
}
