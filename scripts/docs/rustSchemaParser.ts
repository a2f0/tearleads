/**
 * Zero-Cargo parser for Tearleads' canonical Rust SQLite schema catalog under
 * `packages/core/crates/tearleads-client/src/schema/` and its migration
 * registry. Extracts every `TableDefinition` declaration, its `///` doc
 * comment, any leading `//` comments on index DDL strings, the `TABLE_GROUPS`
 * module registry, and the ordered migration list.
 */
import { TokenCursor, tokenizeRust } from "./rustLexer";

export interface ParsedRustIndex {
  readonly sql: string;
  readonly comment: string | null;
}

export interface ParsedRustTable {
  readonly exportName: string;
  readonly name: string;
  readonly kind: "table" | "virtual";
  readonly createSql: string;
  readonly indexes: readonly ParsedRustIndex[];
  readonly docComment: string;
}

function consumeOptionalComma(cursor: TokenCursor): void {
  if (cursor.isNext("punct", ",")) cursor.nextCode();
}

function parseIndexesSlice(cursor: TokenCursor): ParsedRustIndex[] {
  cursor.expectSequence([
    ["punct", "&"],
    ["punct", "["],
  ]);
  const indexes: ParsedRustIndex[] = [];
  while (true) {
    const comment = cursor.takeLeadingLineComments();
    if (cursor.isNext("punct", "]")) {
      if (comment !== null) {
        throw new Error(
          `${cursor.fileName}: trailing comment without index DDL: ${comment}`,
        );
      }
      cursor.nextCode();
      return indexes;
    }
    indexes.push({ sql: cursor.expect("string").value, comment });
    consumeOptionalComma(cursor);
  }
}

function parseSliceOf(cursor: TokenCursor, kind: "string" | "ident"): string[] {
  cursor.expectSequence([
    ["punct", "&"],
    ["punct", "["],
  ]);
  const values: string[] = [];
  while (!cursor.isNext("punct", "]")) {
    values.push(cursor.expect(kind).value);
    consumeOptionalComma(cursor);
  }
  cursor.expect("punct", "]");
  return values;
}

function skipUseStatement(cursor: TokenCursor): void {
  while (cursor.peek() !== undefined) {
    const token = cursor.nextCode();
    if (token?.kind === "punct" && token.value === ";") return;
  }
}

function parseTableKind(
  cursor: TokenCursor,
  exportName: string,
): "table" | "virtual" {
  cursor.expectSequence([
    ["ident", "TableKind"],
    ["punct", "::"],
  ]);
  const variant = cursor.expect("ident").value;
  if (variant === "Table") return "table";
  if (variant === "Virtual") return "virtual";
  throw new Error(
    `${cursor.fileName}: ${exportName} has unknown TableKind::${variant}`,
  );
}

interface MutableTableFields {
  name?: string;
  kind?: "table" | "virtual";
  createSql?: string;
  indexes?: ParsedRustIndex[];
}

function parseTableFieldValue(
  cursor: TokenCursor,
  exportName: string,
  field: string,
  target: MutableTableFields,
): void {
  if (field === "name") {
    target.name = cursor.expect("string").value;
  } else if (field === "kind") {
    target.kind = parseTableKind(cursor, exportName);
  } else if (field === "category") {
    cursor.expectSequence([
      ["ident", "TableCategory"],
      ["punct", "::"],
    ]);
    cursor.expect("ident");
  } else if (field === "create_sql") {
    target.createSql = cursor.expect("string").value;
  } else if (field === "indexes") {
    target.indexes = parseIndexesSlice(cursor);
  } else if (field === "required_columns") {
    parseSliceOf(cursor, "string");
  } else {
    throw new Error(
      `${cursor.fileName}: ${exportName} has unexpected field '${field}'`,
    );
  }
}

function parseTableDefinitionLiteral(
  cursor: TokenCursor,
  exportName: string,
  docComment: string,
): ParsedRustTable {
  cursor.expectSequence([
    ["ident", "TableDefinition"],
    ["punct", "{"],
  ]);
  const fields: MutableTableFields = {};
  const seenFields = new Set<string>();
  while (!cursor.isNext("punct", "}")) {
    const field = cursor.expect("ident").value;
    if (seenFields.has(field)) {
      throw new Error(
        `${cursor.fileName}: ${exportName} declares '${field}' twice`,
      );
    }
    seenFields.add(field);
    cursor.expect("punct", ":");
    parseTableFieldValue(cursor, exportName, field, fields);
    consumeOptionalComma(cursor);
  }
  cursor.expect("punct", "}");
  if (
    fields.name === undefined ||
    fields.kind === undefined ||
    fields.createSql === undefined ||
    fields.indexes === undefined
  ) {
    throw new Error(
      `${cursor.fileName}: ${exportName} is missing required TableDefinition fields`,
    );
  }
  return {
    exportName,
    name: fields.name,
    kind: fields.kind,
    createSql: fields.createSql,
    indexes: fields.indexes,
    docComment,
  };
}

function verifyExactSetMatch(
  fileName: string,
  declared: ReadonlySet<string>,
  referenced: readonly string[],
  listLabel: string,
  missingLabel: (name: string) => string,
  unknownLabel: (name: string) => string,
): void {
  const seen = new Set<string>();
  for (const name of referenced) {
    if (seen.has(name)) {
      throw new Error(`${fileName}: ${listLabel} lists ${name} more than once`);
    }
    if (!declared.has(name)) {
      throw new Error(`${fileName}: ${unknownLabel(name)}`);
    }
    seen.add(name);
  }
  for (const name of declared) {
    if (!seen.has(name)) throw new Error(`${fileName}: ${missingLabel(name)}`);
  }
}

interface ParsedModuleState {
  readonly tables: ParsedRustTable[];
  readonly declaredConsts: Set<string>;
  exportedTableRefs?: string[];
}

function parseTableModuleConst(
  cursor: TokenCursor,
  docComment: string,
  state: ParsedModuleState,
): void {
  cursor.expect("ident", "const");
  const ident = cursor.expect("ident").value;
  cursor.expect("punct", ":");
  if (cursor.isNext("ident", "TableDefinition")) {
    cursor.nextCode();
    cursor.expect("punct", "=");
    if (state.declaredConsts.has(ident)) {
      throw new Error(`${cursor.fileName}: duplicate TableDefinition ${ident}`);
    }
    state.declaredConsts.add(ident);
    state.tables.push(parseTableDefinitionLiteral(cursor, ident, docComment));
    cursor.expect("punct", ";");
    return;
  }
  if (ident === "TABLES") {
    cursor.expectSequence([
      ["punct", "&"],
      ["punct", "["],
      ["ident", "TableDefinition"],
      ["punct", "]"],
      ["punct", "="],
    ]);
    state.exportedTableRefs = parseSliceOf(cursor, "ident");
    cursor.expect("punct", ";");
    return;
  }
  throw new Error(
    `${cursor.fileName}: unexpected const '${ident}' in schema table module`,
  );
}

/**
 * Parses one Rust table module under `schema/tables/*.rs`. Requires every
 * `TableDefinition` to be a named `const` registered in `TABLES`.
 */
export function parseRustTableModule(
  fileName: string,
  text: string,
): readonly ParsedRustTable[] {
  const cursor = new TokenCursor(fileName, text, tokenizeRust(fileName, text));
  const state: ParsedModuleState = { tables: [], declaredConsts: new Set() };
  while (cursor.peek() !== undefined) {
    const docComment = cursor.takeLeadingDocComments();
    cursor.skipAttributes();
    cursor.skipVisibility();
    const head = cursor.peek();
    if (head === undefined) break;
    if (head.kind === "ident" && head.value === "use") {
      skipUseStatement(cursor);
    } else if (head.kind === "ident" && head.value === "const") {
      parseTableModuleConst(cursor, docComment, state);
    } else {
      throw new Error(
        `${fileName}: unexpected top-level token '${head.value}' in schema table module`,
      );
    }
  }
  if (state.exportedTableRefs === undefined) {
    throw new Error(`${fileName}: missing TABLES slice declaration`);
  }
  verifyExactSetMatch(
    fileName,
    state.declaredConsts,
    state.exportedTableRefs,
    "TABLES",
    (name) => `${name} is not listed in TABLES`,
    (name) => `TABLES references undeclared TableDefinition ${name}`,
  );
  return state.tables;
}

function parseTableGroupsConst(cursor: TokenCursor): string[] {
  cursor.expectSequence([
    ["ident", "const"],
    ["ident", "TABLE_GROUPS"],
    ["punct", ":"],
    ["punct", "&"],
    ["punct", "["],
    ["punct", "&"],
    ["punct", "["],
    ["ident", "TableDefinition"],
    ["punct", "]"],
    ["punct", "]"],
    ["punct", "="],
    ["punct", "&"],
    ["punct", "["],
  ]);
  const registered: string[] = [];
  while (!cursor.isNext("punct", "]")) {
    const modName = cursor.expect("ident").value;
    cursor.expectSequence([
      ["punct", "::"],
      ["ident", "TABLES"],
    ]);
    registered.push(modName);
    consumeOptionalComma(cursor);
  }
  cursor.expectSequence([
    ["punct", "]"],
    ["punct", ";"],
  ]);
  return registered;
}

function parseModDeclaration(
  cursor: TokenCursor,
  declaredMods: Set<string>,
): void {
  cursor.expect("ident", "mod");
  const modName = cursor.expect("ident").value;
  cursor.expect("punct", ";");
  if (declaredMods.has(modName)) {
    throw new Error(`${cursor.fileName}: duplicate mod ${modName}`);
  }
  declaredMods.add(modName);
}

/**
 * Parses `schema/tables/mod.rs` and returns the submodule names registered in
 * `TABLE_GROUPS`, failing if any `mod <name>;` is unregistered or vice versa.
 */
export function parseRustTableGroupRegistry(
  fileName: string,
  text: string,
): readonly string[] {
  const cursor = new TokenCursor(fileName, text, tokenizeRust(fileName, text));
  const declaredMods = new Set<string>();
  let groupModules: string[] | undefined;

  while (cursor.peek() !== undefined) {
    cursor.takeLeadingDocComments();
    cursor.skipAttributes();
    cursor.skipVisibility();
    const head = cursor.peek();
    if (head === undefined) break;
    if (head.kind === "ident" && head.value === "mod") {
      parseModDeclaration(cursor, declaredMods);
    } else if (head.kind === "ident" && head.value === "use") {
      skipUseStatement(cursor);
    } else if (head.kind === "ident" && head.value === "const") {
      groupModules = parseTableGroupsConst(cursor);
    } else {
      throw new Error(
        `${fileName}: unexpected top-level token '${head.value}'`,
      );
    }
  }

  if (groupModules === undefined) {
    throw new Error(`${fileName}: missing TABLE_GROUPS declaration`);
  }
  verifyExactSetMatch(
    fileName,
    declaredMods,
    groupModules,
    "TABLE_GROUPS",
    (name) => `mod ${name} is not registered in TABLE_GROUPS`,
    (name) => `TABLE_GROUPS references undeclared mod ${name}`,
  );
  return groupModules;
}
