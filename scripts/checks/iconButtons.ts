import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import * as ts from "typescript/ast";
import { parseSourceFile, type TypeScriptApi } from "../lib/typescriptApi";

/**
 * Where every icon-only button takes the shared size. `@tearleads/windowing`
 * is published on its own and cannot use `@tearleads/ui`'s class, so its few
 * chrome buttons are sized in its own stylesheets.
 */
export const iconButtonRoots = ["packages/app/src"] as const;

export const iconButtonClass = "icon-button";

/** Tags whose children are what the button draws. */
const buttonTags = new Set(["a", "button", "MiniAppButton"]);

/**
 * What a button draws. A `symbol` is a character standing in for an icon, such
 * as "+" or "×"; `other` is anything the source alone cannot tell.
 */
type Drawn = "icon" | "other" | "symbol" | "text";

export interface IconButtonViolation {
  readonly column: number;
  readonly filePath: string;
  readonly line: number;
  readonly problem: "missing-class" | "symbol";
}

function listIconButtonSources(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?<!\.test)\.tsx$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort((left, right) => (left < right ? -1 : 1));
}

function isLiteral(
  node: ts.Node,
): node is ts.NoSubstitutionTemplateLiteral | ts.StringLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function drawnText(text: string): Drawn[] {
  const shown = text.replace(/&#?\w+;/gu, "×").trim();
  if (shown === "") return [];
  return [/[\p{L}\p{N}]/u.test(shown) ? "text" : "symbol"];
}

function drawnTag(tagName: string): Drawn {
  return tagName === "svg" || tagName.endsWith("Icon") ? "icon" : "other";
}

function drawnBy(node: ts.Node, sourceFile: ts.SourceFile): Drawn[] {
  const all = (nodes: Iterable<ts.Node>) =>
    [...nodes].flatMap((child) => drawnBy(child, sourceFile));
  if (ts.isJsxText(node)) return drawnText(node.text);
  if (isLiteral(node)) return drawnText(node.text);
  if (ts.isJsxFragment(node)) return all(node.children);
  if (ts.isJsxExpression(node)) {
    return node.expression ? drawnBy(node.expression, sourceFile) : [];
  }
  if (ts.isParenthesizedExpression(node)) {
    return drawnBy(node.expression, sourceFile);
  }
  if (ts.isConditionalExpression(node)) {
    return all([node.whenTrue, node.whenFalse]);
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return drawnBy(node.right, sourceFile);
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) return [];
  if (ts.isJsxSelfClosingElement(node)) {
    return [drawnTag(node.tagName.getText(sourceFile))];
  }
  if (ts.isJsxElement(node)) {
    const drawn = drawnTag(node.openingElement.tagName.getText(sourceFile));
    return drawn === "icon" ? [drawn] : all(node.children);
  }
  return ["other"];
}

function hasIconButtonClass(
  element: ts.JsxOpeningElement,
  sourceFile: ts.SourceFile,
): boolean {
  const className = element.attributes.properties.find(
    (property) =>
      ts.isJsxAttribute(property) &&
      property.name.getText(sourceFile) === "className",
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (isLiteral(node) && node.text.split(/\s+/u).includes(iconButtonClass)) {
      found = true;
    }
    node.forEachChild(visit);
  };
  if (className) visit(className);
  return found;
}

function iconButtonProblem(
  node: ts.JsxElement,
  sourceFile: ts.SourceFile,
): IconButtonViolation["problem"] | null {
  const { openingElement } = node;
  if (!buttonTags.has(openingElement.tagName.getText(sourceFile))) return null;
  const drawn = new Set(
    [...node.children].flatMap((child) => drawnBy(child, sourceFile)),
  );
  if (drawn.size === 0 || drawn.has("text") || drawn.has("other")) return null;
  if (drawn.has("symbol")) return "symbol";
  return hasIconButtonClass(openingElement, sourceFile)
    ? null
    : "missing-class";
}

export async function collectIconButtonViolations(
  api: TypeScriptApi,
  filePath: string,
  sourceText: string,
): Promise<IconButtonViolation[]> {
  const sourceFile = await parseSourceFile(api, filePath, sourceText);
  const violations: IconButtonViolation[] = [];
  const visit = (node: ts.Node): void => {
    const problem = ts.isJsxElement(node)
      ? iconButtonProblem(node, sourceFile)
      : null;
    if (problem) {
      const { character, line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      violations.push({
        column: character + 1,
        filePath,
        line: line + 1,
        problem,
      });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return violations;
}

export async function scanIconButtons(
  api: TypeScriptApi,
  cwd: string,
): Promise<IconButtonViolation[]> {
  const filePaths = iconButtonRoots.flatMap((root) =>
    listIconButtonSources(join(cwd, root)),
  );
  const violations = await Promise.all(
    filePaths.map(async (filePath) =>
      collectIconButtonViolations(
        api,
        relative(cwd, filePath).replace(/\\/gu, "/"),
        await readFile(filePath, "utf8"),
      ),
    ),
  );
  return violations.flat();
}
