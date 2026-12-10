/**
 * Parses Tearleads' canonical SQLite migration registry from Rust source
 * (`persistence/migrations.rs` and `schema/migrations_registry.rs`) without
 * invoking `cargo`.
 */
import { TokenCursor, tokenizeRust } from "./rustLexer";

interface MigrationSpec {
  readonly version: number;
  readonly name: string;
}

function consumeOptionalComma(cursor: TokenCursor): void {
  if (cursor.isNext("punct", ",")) cursor.nextCode();
}

function skipTypeAnnotation(cursor: TokenCursor, constName: string): void {
  cursor.expect("punct", ":");
  while (!cursor.isNext("punct", "=")) {
    if (cursor.nextCode() === undefined) {
      throw new Error(`${cursor.fileName}: malformed const ${constName}`);
    }
  }
  cursor.expect("punct", "=");
}

function parseConstScalar(
  fileName: string,
  text: string,
  constName: string,
  expectedKind: "string" | "number",
): string {
  const cursor = new TokenCursor(fileName, text, tokenizeRust(fileName, text));
  while (cursor.peek() !== undefined) {
    const token = cursor.nextCode();
    if (
      token?.kind === "ident" &&
      token.value === "const" &&
      cursor.isNext("ident", constName)
    ) {
      cursor.nextCode();
      skipTypeAnnotation(cursor, constName);
      const value = cursor.expect(expectedKind).value;
      cursor.expect("punct", ";");
      return value;
    }
  }
  throw new Error(`${fileName}: missing const ${constName}`);
}

function parseMigrationSpec(cursor: TokenCursor): MigrationSpec {
  cursor.expectSequence([
    ["ident", "LocalMigrationSpec"],
    ["punct", "{"],
  ]);
  let version: number | undefined;
  let name: string | undefined;
  while (!cursor.isNext("punct", "}")) {
    const field = cursor.expect("ident").value;
    cursor.expect("punct", ":");
    if (field === "version") {
      version = Number(cursor.expect("number").value.replaceAll("_", ""));
    } else if (field === "name") {
      name = cursor.expect("string").value;
    } else {
      throw new Error(
        `${cursor.fileName}: unexpected LocalMigrationSpec field '${field}'`,
      );
    }
    consumeOptionalComma(cursor);
  }
  cursor.expect("punct", "}");
  if (version === undefined || name === undefined) {
    throw new Error(
      `${cursor.fileName}: LocalMigrationSpec is missing version or name`,
    );
  }
  return { version, name };
}

function parseMigrationSpecs(
  registryFile: string,
  registryText: string,
): readonly MigrationSpec[] {
  const cursor = new TokenCursor(
    registryFile,
    registryText,
    tokenizeRust(registryFile, registryText),
  );
  while (cursor.peek() !== undefined) {
    const token = cursor.nextCode();
    if (
      token?.kind === "ident" &&
      token.value === "const" &&
      cursor.isNext("ident", "CANONICAL_LOCAL_SCHEMA_MIGRATIONS")
    ) {
      cursor.nextCode();
      cursor.expectSequence([
        ["punct", ":"],
        ["punct", "&"],
        ["punct", "["],
        ["ident", "LocalMigrationSpec"],
        ["punct", "]"],
        ["punct", "="],
        ["punct", "&"],
        ["punct", "["],
      ]);
      const specs: MigrationSpec[] = [];
      while (!cursor.isNext("punct", "]")) {
        specs.push(parseMigrationSpec(cursor));
        consumeOptionalComma(cursor);
      }
      cursor.expectSequence([
        ["punct", "]"],
        ["punct", ";"],
      ]);
      return specs;
    }
  }
  throw new Error(`${registryFile}: missing CANONICAL_LOCAL_SCHEMA_MIGRATIONS`);
}

/**
 * Parses the canonical SQLite migration list (`baseline` at v1 plus v2..=N)
 * from `persistence/migrations.rs` and `schema/migrations_registry.rs`.
 */
export function parseRustMigrations(
  baselineFile: string,
  baselineText: string,
  registryFile: string,
  registryText: string,
): readonly string[] {
  const baselineVersion = Number(
    parseConstScalar(
      baselineFile,
      baselineText,
      "LOCAL_SCHEMA_BASELINE_VERSION",
      "number",
    ).replaceAll("_", ""),
  );
  if (baselineVersion !== 1) {
    throw new Error(
      `${baselineFile}: expected LOCAL_SCHEMA_BASELINE_VERSION = 1, found ${baselineVersion}`,
    );
  }
  const baselineName = parseConstScalar(
    baselineFile,
    baselineText,
    "LOCAL_SCHEMA_BASELINE_NAME",
    "string",
  );
  const latestVersion = Number(
    parseConstScalar(
      registryFile,
      registryText,
      "LOCAL_SCHEMA_LATEST_VERSION",
      "number",
    ).replaceAll("_", ""),
  );
  const specs = parseMigrationSpecs(registryFile, registryText);
  let expectedVersion = 2;
  for (const spec of specs) {
    if (spec.version !== expectedVersion) {
      throw new Error(
        `${registryFile}: expected migration version ${expectedVersion}, found ${spec.version} (${spec.name})`,
      );
    }
    expectedVersion += 1;
  }
  const actualLatest = specs.at(-1)?.version ?? 1;
  if (actualLatest !== latestVersion) {
    throw new Error(
      `${registryFile}: LOCAL_SCHEMA_LATEST_VERSION (${latestVersion}) does not match last migration (${actualLatest})`,
    );
  }
  return [baselineName, ...specs.map((spec) => spec.name)];
}
