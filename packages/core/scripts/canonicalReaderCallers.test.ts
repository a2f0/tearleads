import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Glob } from "bun";

/**
 * The engine and the page read decimal numbers with different readers, which
 * disagree about a number spelled with some 655,360 zeros (see
 * `tearleads-core/src/canonical/double.rs`). That is harmless as long as
 * canonical JSON only reads text that a JSON writer wrote, never the raw text
 * of a server, a file or a person.
 */
const WHAT_TO_CHECK =
  "Check that `serde_json::to_string` wrote the text just before canonical JSON reads it, or that every number in it is refused; then list the file here.";

/** These read a stored text as it is, and refuse every number in it. */
const REFUSE_NUMBERS = [
  "tearleads-client/src/backup/anchors_terminal.rs",
  "tearleads-client/src/repos/document_create_targets.rs",
];
/** These read what `serde_json` wrote just before, which is checked below. */
const READ_WRITTEN_TEXT = [
  "tearleads-engine/src/admin/policy_journal.rs",
  "tearleads-engine/src/admin/policy_journal_codec.rs",
  "tearleads-engine/src/auth/register_containers.rs",
  "tearleads-engine/src/sync/attachments/sign.rs",
  "tearleads-engine/src/sync/attachments/verify_anchor.rs",
  "tearleads-engine/src/sync/mod.rs",
  "tearleads-engine/src/sync/mutations/author.rs",
  "tearleads-engine/src/sync/mutations/projection_replay.rs",
  "tearleads-engine/src/sync/projections_citations.rs",
];
/** `artifact_from_json` and the artifact that stands for `undefined`. */
const ARTIFACTS_BUILT = { "tearleads-engine/src/sync/mod.rs": 2 };

const crates = resolve(import.meta.dir, "../crates");
/** The readers themselves, the wire types, and crates that only test. */
const NOT_SCANNED = /^tearleads-(?:core|proto|bench|fuzz|sim)\//;
/** Tests, and the server that the command line mocks for itself. */
const TEST_SOURCE = /test|fixture|mock/;

/** The source without comments, and without imports that rename no reader. */
function codeOf(source: string): string {
  return source
    .replace(/\/\/.*$/gm, "")
    .replace(/^\s*(?:pub(?:\([^)]*\))? )?use [^;]*;/gm, (statement) =>
      /_json(?:_within)? as /.test(statement) ? statement : "",
    );
}

/** Whether the last thing to name `text` in `before` let `serde_json` write it. */
function isWritten(text: string, before: string): boolean {
  const named = new RegExp(
    `\\blet\\s+(?:mut\\s+)?${text}\\b(?:\\s*:[^=;]*)?\\s*=\\s*(serde_json::to_string\\()?|\\b${text}\\s*:(?!:)|\\|\\s*${text}\\s*\\|`,
    "g",
  );
  return [...before.matchAll(named)].at(-1)?.[1] !== undefined;
}

/** For each mention of a reader, whether it reads text `serde_json` wrote. */
function readsOf(code: string): boolean[] {
  const reads =
    /\b(?:parse_canonical_json(?:_within)?|canonicalize_json)\b(?:\(\s*&(\w+)\s*[,)])?/g;
  return [...code.matchAll(reads)].map(
    ({ 1: text, index }) =>
      text !== undefined && isWritten(text, code.slice(0, index)),
  );
}

/** How often the code builds an artifact instead of only naming its type. */
function artifactsBuiltIn(code: string): number {
  const built = /(?<!-> *(?:\w+::)*)\bArtifactJson(?: *\{|::)/g;
  return code.match(built)?.length ?? 0;
}

const sources = [...new Glob("*/src/**/*.rs").scanSync(crates)]
  .filter((path) => !NOT_SCANNED.test(path) && !TEST_SOURCE.test(path))
  .sort()
  .map((path) => ({
    path,
    code: codeOf(readFileSync(resolve(crates, path), "utf8")),
  }));

describe("the scan", () => {
  const written = "let raw = serde_json::to_string(value)?;";

  test("tells written text from raw text", () => {
    expect(readsOf(`${written} canonicalize_json(&raw)`)).toEqual([true]);
    for (const code of [
      "let raw = response.text(); canonicalize_json(&raw)",
      `${written} } fn f(raw: &str) { canonicalize_json(&raw)`,
      `${written} texts.map(|raw| canonicalize_json(&raw))`,
      `${written} canonicalize_json(&response.text)`,
      `${written} texts.map(canonicalize_json)`,
    ]) {
      expect(readsOf(code), code).toEqual([false]);
    }
  });

  test("skips an import and a comment, but not a new name", () => {
    expect(readsOf(codeOf("use core::{Json, canonicalize_json};"))).toEqual([]);
    expect(readsOf(codeOf("// canonicalize_json(&raw)"))).toEqual([]);
    expect(readsOf(codeOf("use core::{canonicalize_json as c};"))).toEqual([
      false,
    ]);
  });

  test("tells an artifact that is built from its type", () => {
    expect(artifactsBuiltIn("Ok(ArtifactJson { json, notes })")).toBe(1);
    expect(artifactsBuiltIn("ArtifactJson::decode(bytes)")).toBe(1);
    expect(artifactsBuiltIn("fn f(a: ArtifactJson) -> ArtifactJson {")).toBe(0);
    expect(artifactsBuiltIn("fn f() -> v1::ArtifactJson {")).toBe(0);
  });
});

describe("canonical JSON reads no raw text", () => {
  test("only the listed files read canonical JSON", () => {
    const found = sources.filter(({ code }) => readsOf(code).length > 0);
    expect(
      found.map(({ path }) => path),
      WHAT_TO_CHECK,
    ).toEqual([...REFUSE_NUMBERS, ...READ_WRITTEN_TEXT]);
  });

  test("what they read was written by serde_json", () => {
    const raw = sources.filter(
      ({ path, code }) =>
        !REFUSE_NUMBERS.includes(path) && readsOf(code).includes(false),
    );
    expect(
      raw.map(({ path }) => path),
      WHAT_TO_CHECK,
    ).toEqual([]);
  });

  test("only the listed files build an artifact", () => {
    const found = sources.flatMap(({ path, code }) => {
      const built = artifactsBuiltIn(code);
      return built > 0 ? [[path, built] as const] : [];
    });
    expect(Object.fromEntries(found), WHAT_TO_CHECK).toEqual(ARTIFACTS_BUILT);
  });
});

test("only the engine switches canonical JSON to serde_json's reader", () => {
  const switching = [...new Glob("*/Cargo.toml").scanSync(crates)].filter(
    (path) =>
      path !== "tearleads-core/Cargo.toml" &&
      readFileSync(resolve(crates, path), "utf8").includes("serde-json"),
  );
  expect(switching).toEqual(["tearleads-engine/Cargo.toml"]);
});
