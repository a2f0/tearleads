import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Glob } from "bun";

/**
 * The engine and the page read decimal numbers with different readers, which
 * disagree about a number spelled with some 655,360 zeros (see
 * `tearleads-core/src/canonical/double.rs`). That is harmless as long as
 * canonical JSON only reads text that a JSON writer wrote, never the raw text
 * of a server, a file or a person. The page's two writers, `canonical.ts` and
 * `artifactJson.ts` in `packages/crypto`, use `JSON.stringify`; this check
 * covers the Rust crates.
 */
const WHAT_TO_CHECK =
  "Check that `serde_json::to_string` wrote the text just before canonical JSON reads it, or that every number in it is refused; then list the file here.";

/** These read a stored text as it is, and refuse every number in it. */
const REFUSE_NUMBERS = [
  "tearleads-client/src/backup/anchors_terminal.rs",
  "tearleads-client/src/repos/devices/own_device_labels.rs",
  "tearleads-client/src/repos/document_create_targets.rs",
];
/** These read what `serde_json` wrote just before, which is checked below. */
const READ_WRITTEN_TEXT = [
  "tearleads-engine/src/admin/policy_journal.rs",
  "tearleads-engine/src/admin/policy_journal_codec.rs",
  "tearleads-engine/src/auth/register_containers.rs",
  "tearleads-engine/src/sync/attachments/sign.rs",
  "tearleads-engine/src/sync/attachments/verify_anchor.rs",
  "tearleads-engine/src/sync/mutations/author.rs",
  "tearleads-engine/src/sync/mutations/verify/projection_verify_parse.rs",
  "tearleads-engine/src/sync/proj/projections_citations_wire.rs",
  "tearleads-engine/src/sync/transport/primitives_wire.rs",
];
/** `artifact_from_json` and the artifact that stands for `undefined`. */
const ARTIFACTS_BUILT = {
  "tearleads-engine/src/sync/transport/primitives_wire.rs": 2,
};

const crates = resolve(import.meta.dir, "../crates");
/** The readers themselves, the wire types, and crates that only test. */
const NOT_SCANNED = /^tearleads-(?:core|proto|bench|fuzz|sim)\//;
/** Tests, and the server that the command line mocks for itself. */
const TEST_SOURCE = /(?:^|[/_])(?:tests?|fixtures?|mock)(?:[/_.]|$)/;

/** A character, a raw string, a string, or a comment, whichever starts first. */
const LITERAL_OR_COMMENT =
  /'(?:[^'\\]|\\.)'|\b[bc]?r(#*)"[\s\S]*?"\1|"(?:[^"\\]|\\[\s\S])*"|\/\/.*$/gm;

/** The source without comments, and without imports that rename nothing here. */
function codeOf(source: string): string {
  return source
    .replace(LITERAL_OR_COMMENT, (found) =>
      found.startsWith("//") ? "" : found,
    )
    .replace(/^\s*(?:pub(?:\([^)]*\))? )?use [^;]*;/gm, (statement) =>
      /(?:_json(?:_within)?|ArtifactJson) as /.test(statement) ? statement : "",
    );
}

/**
 * Whether `serde_json` wrote `text` in the function that `before` ends in.
 * Any later mention but `&text` may give the name to another text, and so may
 * a fallback for what `serde_json` could not write.
 */
function isWritten(text: string, before: string): boolean {
  const start = [...before.matchAll(/\bfn\s+\w+/g)].at(-1)?.index ?? 0;
  const body = before.slice(start);
  const written = new RegExp(
    `\\blet\\s+${text}(?:\\s*:[^=;]*)?\\s*=\\s*serde_json::to_string\\(`,
    "g",
  );
  const last = [...body.matchAll(written)].at(-1);
  if (last === undefined) return false;
  const since = body.slice(last.index + last[0].length);
  return !new RegExp(
    `(?<!&)\\b${text}\\b|\\.(?:unwrap_or|or_else|or|map_or)\\w*\\(`,
  ).test(since);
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
  const built = /(?<!-> *(?:\w+::)*)\bArtifactJson(?: *\{|::| as )/g;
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
    expect(readsOf(`${written} log(&raw); canonicalize_json(&raw)`)).toEqual([
      true,
    ]);
    for (const code of [
      "let raw = response.text(); canonicalize_json(&raw)",
      `${written} } fn f(raw: &str) { canonicalize_json(&raw)`,
      `${written} } fn f() { canonicalize_json(&raw)`,
      `${written} texts.map(|raw| canonicalize_json(&raw))`,
      `${written} texts.map(|_, raw| canonicalize_json(&raw))`,
      `${written} if let Some(raw) = text { canonicalize_json(&raw)`,
      `${written} for raw in texts { canonicalize_json(&raw)`,
      `${written} let (raw, _) = texts; canonicalize_json(&raw)`,
      `${written} canonicalize_json(&response.text)`,
      "let raw = serde_json::to_string(v).unwrap_or_else(|_| text); canonicalize_json(&raw)",
      "let mut raw = serde_json::to_string(v)?; raw = text; canonicalize_json(&raw)",
      `${written} let raw; raw = response.text; canonicalize_json(&raw)`,
      `${written} texts.map(canonicalize_json)`,
      codeOf('let raw = get("https://a"); canonicalize_json(&raw)'),
      codeOf('let raw = [br"\\", b"//"]; canonicalize_json(&raw)'),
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

  test("skips test files, but no file that only sounds like one", () => {
    for (const path of [
      "src/test_support.rs",
      "src/tests/a.rs",
      "a_fixture.rs",
    ]) {
      expect(TEST_SOURCE.test(path), path).toBe(true);
    }
    for (const path of ["src/latest.rs", "src/sync/attestation.rs"]) {
      expect(TEST_SOURCE.test(path), path).toBe(false);
    }
  });

  test("tells an artifact that is built from its type", () => {
    const renamed = codeOf("use proto::v1::{ArtifactJson as Artifact};");
    expect(artifactsBuiltIn(renamed)).toBe(1);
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
  const switching = [...new Glob("*/Cargo.toml").scanSync(crates)]
    .filter(
      (path) =>
        path !== "tearleads-core/Cargo.toml" &&
        readFileSync(resolve(crates, path), "utf8").includes("serde-json"),
    )
    .sort();
  expect(switching).toEqual(["tearleads-engine/Cargo.toml"]);
});
