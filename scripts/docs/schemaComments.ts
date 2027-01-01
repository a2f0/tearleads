import * as ts from "typescript/ast";
import { parseSourceFile, type TypeScriptApi } from "../lib/typescriptApi";

/**
 * The comments a schema module writes beside its tables: on the table's
 * declaration, on each column property, and on each index or constraint of
 * the table's extra configuration. Tables are Drizzle `pgTable` or
 * `sqliteTable` calls; raw tables are exported `*_DDL` string constants.
 */
export interface TableComments {
  /** The SQL table name for a Drizzle table, the constant name for raw DDL. */
  readonly key: string;
  readonly exportName: string;
  readonly comment: string;
  /** Comments on column properties, by property key. */
  readonly columns: ReadonlyMap<string, string>;
  /** Comments on indexes and constraints, by their SQL name. */
  readonly constraints: ReadonlyMap<string, string>;
}

const tableFactories = new Set(["pgTable", "sqliteTable"]);
const constraintFactories = new Set([
  "check",
  "foreignKey",
  "index",
  "primaryKey",
  "unique",
  "uniqueIndex",
]);
// Tooling directives are not prose.
const directivePattern = /^\s*(?:biome-ignore|@ts-|eslint-|prettier-ignore)/;

function isExported(statement: ts.Statement): boolean {
  return (
    ts.canHaveModifiers(statement) &&
    (statement
      .getModifiers()
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
      false)
  );
}

/** One comment's text, without its delimiters or leading asterisks. */
function commentText(raw: string): string {
  if (raw.startsWith("//")) return raw.replace(/^\/\/\s?/, "");
  const lines = raw
    .replace(/^\/\*\*?/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, "").trimEnd());
  while (lines[0]?.trim() === "") lines.shift();
  while (lines.at(-1)?.trim() === "") lines.pop();
  return lines.join("\n");
}

/**
 * The comments directly before a node, joined. Consecutive `//` lines form
 * one paragraph; a blank line inside a run separates paragraphs.
 */
export function leadingComment(node: ts.Node, text: string): string {
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
  const parts: string[] = [];
  let previousEnd: number | undefined;
  let previousLine = false;
  for (const range of ranges) {
    const raw = text.slice(range.pos, range.end);
    const body = commentText(raw);
    const line = range.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    if (directivePattern.test(body)) continue;
    const gap =
      previousEnd === undefined ? "" : text.slice(previousEnd, range.pos);
    if (parts.length > 0 && line && previousLine && !/\n\s*\n/.test(gap)) {
      parts[parts.length - 1] += `\n${body}`;
    } else {
      parts.push(body);
    }
    previousEnd = range.end;
    previousLine = line;
  }
  return parts.join("\n\n").trim();
}

function unwrap(expression: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
    ? unwrap(expression.expression)
    : expression;
}

/** The innermost call of a builder chain: `index("a").on(b).where(c)`. */
function chainRoot(expression: ts.Expression): ts.CallExpression | undefined {
  let node = unwrap(expression);
  let root: ts.CallExpression | undefined;
  while (ts.isCallExpression(node)) {
    root = node;
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee)) break;
    node = callee.expression;
  }
  return root;
}

function stringArgument(call: ts.CallExpression): string | undefined {
  const [first] = call.arguments;
  return first !== undefined && ts.isStringLiteralLikeNode(first)
    ? first.text
    : undefined;
}

/** The SQL name a constraint element declares, when it names one. */
function constraintName(element: ts.Expression): string | undefined {
  const root = chainRoot(element);
  if (
    root === undefined ||
    !ts.isIdentifier(root.expression) ||
    !constraintFactories.has(root.expression.text)
  ) {
    return undefined;
  }
  const name = stringArgument(root);
  if (name !== undefined) return name;
  // `primaryKey({ name, columns })` and `foreignKey({ name, ... })`.
  const [options] = root.arguments;
  if (options === undefined || !ts.isObjectLiteralExpression(options)) {
    return undefined;
  }
  for (const property of options.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === "name" &&
      ts.isStringLiteralLikeNode(property.initializer)
    ) {
      return property.initializer.text;
    }
  }
  return undefined;
}

function propertyKey(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLikeNode(name)
    ? name.text
    : undefined;
}

/** The comments before an object literal's properties, by property key. */
function propertyComments(
  object: ts.Expression | undefined,
  text: string,
): Map<string, string> {
  const comments = new Map<string, string>();
  if (object === undefined || !ts.isObjectLiteralExpression(object)) {
    return comments;
  }
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const key = propertyKey(property.name);
    const comment = leadingComment(property, text);
    if (key !== undefined && comment !== "") comments.set(key, comment);
  }
  return comments;
}

/** The elements an extra-config callback returns: `(t) => [...]`. */
function configElements(
  config: ts.Expression | undefined,
): readonly ts.Expression[] {
  if (config === undefined || !ts.isArrowFunction(config)) return [];
  const body = ts.isBlock(config.body)
    ? config.body.statements.find(ts.isReturnStatement)?.expression
    : config.body;
  if (body === undefined) return [];
  const value = unwrap(body);
  if (ts.isArrayLiteralExpression(value)) return value.elements;
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.flatMap((property) =>
      ts.isPropertyAssignment(property) ? [property.initializer] : [],
    );
  }
  return [];
}

/** The `{ name: rule }` of a table's `...checks({ name: rule })`. */
function checkRules(element: ts.SpreadElement): ts.Expression | undefined {
  const call = unwrap(element.expression);
  return ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === "checks"
    ? call.arguments[0]
    : undefined;
}

function constraintComments(
  config: ts.Expression | undefined,
  text: string,
): Map<string, string> {
  const comments = new Map<string, string>();
  for (const element of configElements(config)) {
    if (ts.isSpreadElement(element)) {
      for (const [name, comment] of propertyComments(
        checkRules(element),
        text,
      )) {
        comments.set(name, comment);
      }
      continue;
    }
    const name = constraintName(element);
    const holder = ts.isPropertyAssignment(element.parent)
      ? element.parent
      : element;
    const comment = leadingComment(holder, text);
    if (name !== undefined && comment !== "") comments.set(name, comment);
  }
  return comments;
}

/** A string or template literal whose SQL starts by creating a table. */
function createsTable(expression: ts.Expression): boolean {
  const head = ts.isTemplateExpression(expression)
    ? expression.head.text
    : ts.isStringLiteralLikeNode(expression)
      ? expression.text
      : undefined;
  return (
    head !== undefined && /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\b/i.test(head)
  );
}

/** The table one exported declaration makes, if it makes one. */
function declaredTable(
  declaration: ts.VariableDeclaration,
  comment: string,
  fileName: string,
  text: string,
): TableComments | undefined {
  if (!ts.isIdentifier(declaration.name)) return undefined;
  const exportName = declaration.name.text;
  const initializer =
    declaration.initializer && unwrap(declaration.initializer);
  if (
    initializer !== undefined &&
    ts.isCallExpression(initializer) &&
    ts.isIdentifier(initializer.expression) &&
    tableFactories.has(initializer.expression.text)
  ) {
    const sqlName = stringArgument(initializer);
    if (sqlName === undefined) {
      throw new Error(`${fileName}: ${exportName} needs a literal name`);
    }
    const [, columns, config] = initializer.arguments;
    return {
      key: sqlName,
      exportName,
      comment,
      columns: propertyComments(columns, text),
      constraints: constraintComments(config, text),
    };
  }
  if (
    !exportName.endsWith("_DDL") ||
    initializer === undefined ||
    !createsTable(initializer)
  ) {
    return undefined;
  }
  return {
    key: exportName,
    exportName,
    comment,
    columns: new Map(),
    constraints: new Map(),
  };
}

/** Every table a schema module declares, with the comments beside it. */
export async function schemaComments(
  api: TypeScriptApi,
  fileName: string,
  text: string,
): Promise<readonly TableComments[]> {
  const source = await parseSourceFile(api, fileName, text);
  return source.statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement) || !isExported(statement)) return [];
    const comment = leadingComment(statement, text);
    return statement.declarationList.declarations.flatMap(
      (declaration) =>
        declaredTable(declaration, comment, fileName, text) ?? [],
    );
  });
}
