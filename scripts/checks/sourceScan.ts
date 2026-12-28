import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import type * as ts from "typescript/ast";
import { parseSourceFile, type TypeScriptApi } from "../lib/typescriptApi";

export interface SourceLocation {
  readonly column: number;
  readonly filePath: string;
  readonly line: number;
}

/** What a check reports about `node`, or null when it has nothing to say. */
export type NodeRule<T extends object> = (
  node: ts.Node,
  sourceFile: ts.SourceFile,
) => T | null;

/** Applies `rule` to every node of one source, adding where each result is. */
export async function scanSource<T extends object>(
  api: TypeScriptApi,
  filePath: string,
  sourceText: string,
  rule: NodeRule<T>,
): Promise<(SourceLocation & T)[]> {
  const sourceFile = await parseSourceFile(api, filePath, sourceText);
  const found: (SourceLocation & T)[] = [];
  const visit = (node: ts.Node): void => {
    const result = rule(node, sourceFile);
    if (result !== null) {
      const { character, line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      found.push({
        ...result,
        column: character + 1,
        filePath,
        line: line + 1,
      });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return found;
}

/** Applies `rule` to the sources at `filePaths`, naming them relative to `cwd`. */
export async function scanSources<T extends object>(
  api: TypeScriptApi,
  cwd: string,
  filePaths: readonly string[],
  rule: NodeRule<T>,
): Promise<(SourceLocation & T)[]> {
  const found = await Promise.all(
    filePaths.map(async (filePath) =>
      scanSource(
        api,
        relative(cwd, filePath).replace(/\\/g, "/"),
        await readFile(filePath, "utf8"),
        rule,
      ),
    ),
  );
  return found.flat();
}
