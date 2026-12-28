import { readdirSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript/ast";
import type { TypeScriptApi } from "../lib/typescriptApi";
import { type SourceLocation, scanSources } from "./sourceScan";

/**
 * Hash-adjacent source roots. Everything sorted under these paths feeds a
 * hash, a Merkle root, a signed encoding, or a stored identity, so the order
 * must be code-unit (`@tearleads/crypto` `compareCanonicalStrings`), never a
 * locale collation: `localeCompare` without a locale and `Intl.Collator`
 * differ between runtimes and would make two honest devices disagree.
 */
export const canonicalOrderingRoots = [
  "packages/crypto/src",
  "packages/client-sdk/src/data",
] as const;

export interface CanonicalOrderingViolation extends SourceLocation {
  readonly text: string;
}

function isTestSource(fileName: string): boolean {
  return (
    /\.test\.[cm]?tsx?$/.test(fileName) ||
    /testFixtures?\.[cm]?tsx?$/i.test(fileName) ||
    /testUtils\.[cm]?tsx?$/i.test(fileName)
  );
}

export function listCanonicalOrderingSources(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort(
    (left, right) => (left.name < right.name ? -1 : 1),
  )) {
    const entryPath = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listCanonicalOrderingSources(entryPath));
    } else if (/\.[cm]?tsx?$/.test(entry.name) && !isTestSource(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

function isLocaleCompareWithoutLocale(
  node: ts.Node,
): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "localeCompare" &&
    node.arguments.length < 2
  );
}

function isIntlCollator(node: ts.Node): node is ts.PropertyAccessExpression {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Intl" &&
    node.name.text === "Collator"
  );
}

export async function scanCanonicalOrdering(
  api: TypeScriptApi,
  cwd: string,
  roots: readonly string[] = canonicalOrderingRoots,
): Promise<CanonicalOrderingViolation[]> {
  const filePaths = roots.flatMap((root) =>
    listCanonicalOrderingSources(join(cwd, root)),
  );
  return scanSources(api, cwd, filePaths, (node, sourceFile) =>
    isLocaleCompareWithoutLocale(node) || isIntlCollator(node)
      ? { text: node.getText(sourceFile) }
      : null,
  );
}
