import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as ts from "typescript/ast";
import { parseSourceFile, type TypeScriptApi } from "../lib/typescriptApi";

import {
  productionSourceFilePattern,
  testFilePattern,
} from "./dependencySourceRoots";

type SourceFileLister = (dirPath: string) => Promise<string[]>;

export interface ArchitectureCheckResult {
  failed: boolean;
  output: string;
}

export interface ArchitectureCheck {
  run: (api: TypeScriptApi) => Promise<ArchitectureCheckResult | undefined>;
}

interface SourceMatch {
  filePath: string;
  line: string;
  lineNumber: number;
}

function formatViolation(
  name: string,
  message: string,
  details: ReadonlyArray<string>,
): string {
  return [
    `error ${name}: ${message}`,
    ...details.map((detail) => `  ${detail}`),
  ].join("\n");
}

export function createListCheck<T>(params: {
  findItems: (api: TypeScriptApi) => Promise<ReadonlyArray<T>>;
  formatItem: (item: T) => string;
  message: string;
  name: string;
}): ArchitectureCheck {
  return {
    async run(api) {
      const items = await params.findItems(api);

      if (items.length === 0) {
        return undefined;
      }

      return {
        failed: true,
        output: formatViolation(
          params.name,
          params.message,
          items.map(params.formatItem),
        ),
      };
    },
  };
}

async function listSourceFiles(
  dirPath: string,
  includeFile: (filePath: string) => boolean,
): Promise<string[]> {
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  const nestedFiles = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(dirPath, entry.name);

      if (entry.isDirectory()) {
        return listSourceFiles(entryPath, includeFile);
      }

      return includeFile(entryPath) ? [entryPath] : [];
    }),
  );

  return nestedFiles.flat();
}

export async function listProductionSourceFiles(
  dirPath: string,
): Promise<string[]> {
  return listSourceFiles(
    dirPath,
    (filePath) =>
      productionSourceFilePattern.test(filePath) &&
      !testFilePattern.test(filePath),
  );
}

export async function listTestSourceFiles(dirPath: string): Promise<string[]> {
  return listSourceFiles(dirPath, (filePath) => testFilePattern.test(filePath));
}

function matchesPattern(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(value);
}

export async function listExactSourceFile(filePath: string): Promise<string[]> {
  return [filePath];
}

async function listedSourceFiles(
  entryPoints: ReadonlyArray<string>,
  listFiles: SourceFileLister,
): Promise<string[]> {
  const sourceFiles = (await Promise.all(entryPoints.map(listFiles))).flat();

  return [...new Set(sourceFiles)].sort();
}

async function findSourceTextMatches(params: {
  entryPoints: ReadonlyArray<string>;
  listFiles?: SourceFileLister | undefined;
  pattern: RegExp;
}): Promise<SourceMatch[]> {
  const sourceFiles = await listedSourceFiles(
    params.entryPoints,
    params.listFiles ?? listProductionSourceFiles,
  );
  const fileMatches = await Promise.all(
    sourceFiles.map(async (filePath) => {
      const content = await readFile(filePath, "utf8");
      const codeOnlyContent = sourceTextWithoutComments(content, filePath);
      const originalLines = content.split("\n");

      return codeOnlyContent
        .split("\n")
        .flatMap((line, index): SourceMatch[] => {
          if (!matchesPattern(params.pattern, line)) {
            return [];
          }

          return [
            {
              filePath,
              line: originalLines[index] ?? line,
              lineNumber: index + 1,
            },
          ];
        });
    }),
  );

  return fileMatches.flat();
}

function sourceLanguageVariant(filePath: string): ts.LanguageVariant {
  return filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
    ? ts.LanguageVariant.JSX
    : ts.LanguageVariant.Standard;
}

function maskNonNewlineCharacters(
  characters: string[],
  start: number,
  end: number,
): void {
  for (let index = start; index < end; index += 1) {
    if (characters[index] !== "\n" && characters[index] !== "\r") {
      characters[index] = " ";
    }
  }
}

function sourceTextWithoutComments(content: string, filePath: string): string {
  const characters = content.split("");
  const scanner = ts.createScanner(
    false,
    sourceLanguageVariant(filePath),
    content,
  );
  let token = scanner.scan();

  while (token !== ts.SyntaxKind.EndOfFile) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      maskNonNewlineCharacters(
        characters,
        scanner.getTokenStart(),
        scanner.getTokenEnd(),
      );
    }

    // TypeScript 7.1.2 does not advance past a `#` that starts no identifier.
    if (scanner.getTokenEnd() === scanner.getTokenStart()) {
      scanner.resetTokenState(scanner.getTokenEnd() + 1);
    }
    token = scanner.scan();
  }

  return characters.join("");
}

function sourceScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx") || filePath.endsWith(".jsx")) {
    return ts.ScriptKind.TSX;
  }
  if (filePath.endsWith(".json")) {
    return ts.ScriptKind.JSON;
  }

  return ts.ScriptKind.TS;
}

function isStringModuleSpecifier(
  node: ts.Node,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/** The specifier an import, a re-export, or an `import()` type names, if any. */
export function moduleSpecifierFromNode(
  node: ts.Node,
): ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | undefined {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier &&
    isStringModuleSpecifier(node.moduleSpecifier)
  ) {
    return node.moduleSpecifier;
  }

  if (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  ) {
    const [argument] = node.arguments;
    return argument && isStringModuleSpecifier(argument) ? argument : undefined;
  }

  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    isStringModuleSpecifier(node.argument.literal)
  ) {
    return node.argument.literal;
  }

  return undefined;
}

interface ModuleSpecifier extends SourceMatch {
  specifier: string;
}

// Many checks read the same files; parse each file once per compiler.
const moduleSpecifiers = new WeakMap<
  TypeScriptApi,
  Map<string, Promise<ModuleSpecifier[]>>
>();

function moduleSpecifiersOf(
  api: TypeScriptApi,
  filePath: string,
): Promise<ModuleSpecifier[]> {
  const byFile = moduleSpecifiers.getOrInsertComputed(api, () => new Map());
  return byFile.getOrInsertComputed(filePath, () =>
    readModuleSpecifiers(api, filePath),
  );
}

async function readModuleSpecifiers(
  api: TypeScriptApi,
  filePath: string,
): Promise<ModuleSpecifier[]> {
  const content = await readFile(filePath, "utf8");
  const sourceFile = await parseSourceFile(
    api,
    filePath,
    content,
    sourceScriptKind(filePath),
  );
  const lines = content.split("\n");
  const specifiers: ModuleSpecifier[] = [];

  function visit(node: ts.Node) {
    const moduleSpecifier = moduleSpecifierFromNode(node);
    if (moduleSpecifier) {
      const location = sourceFile.getLineAndCharacterOfPosition(
        moduleSpecifier.getStart(sourceFile),
      );

      specifiers.push({
        filePath,
        line: lines[location.line]?.trim() ?? moduleSpecifier.text,
        lineNumber: location.line + 1,
        specifier: moduleSpecifier.text,
      });
    }

    node.forEachChild(visit);
  }

  visit(sourceFile);

  return specifiers;
}

async function findModuleSpecifierMatches(
  api: TypeScriptApi,
  params: {
    entryPoints: ReadonlyArray<string>;
    listFiles?: SourceFileLister | undefined;
    matches: (specifier: string) => boolean;
  },
): Promise<SourceMatch[]> {
  const sourceFiles = await listedSourceFiles(
    params.entryPoints,
    params.listFiles ?? listProductionSourceFiles,
  );
  const fileSpecifiers = await Promise.all(
    sourceFiles.map((filePath) => moduleSpecifiersOf(api, filePath)),
  );

  return fileSpecifiers
    .flat()
    .filter(({ specifier }) => params.matches(specifier));
}

function sourceMatchDetail(match: SourceMatch): string {
  return `${match.filePath}:${match.lineNumber}: ${match.line.trim()}`;
}

export function createSourceTextCheck(params: {
  entryPoints: ReadonlyArray<string>;
  listFiles?: SourceFileLister;
  message: string;
  name: string;
  pattern: RegExp;
}): ArchitectureCheck {
  return createListCheck({
    findItems: () =>
      findSourceTextMatches({
        entryPoints: params.entryPoints,
        listFiles: params.listFiles,
        pattern: params.pattern,
      }),
    formatItem: sourceMatchDetail,
    message: params.message,
    name: params.name,
  });
}

export function createModuleSpecifierCheck(params: {
  entryPoints: ReadonlyArray<string>;
  listFiles?: SourceFileLister;
  matches: (specifier: string) => boolean;
  message: string;
  name: string;
}): ArchitectureCheck {
  return createListCheck({
    findItems: (api) =>
      findModuleSpecifierMatches(api, {
        entryPoints: params.entryPoints,
        listFiles: params.listFiles,
        matches: params.matches,
      }),
    formatItem: sourceMatchDetail,
    message: params.message,
    name: params.name,
  });
}
