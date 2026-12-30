import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_DOCUMENT_PEER_FRONTIERS } from "@tearleads/validators/response";
import * as validatorLimits from "@tearleads/validators/util";
import { PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT } from "../principalPolicyHistory/principalPolicyHistoryTypes";
import { CONTENT_RECORD_ENCRYPTION_SUITE } from "../writeHeader/writeHeaderTypes";
import * as artifactLimits from "./artifactJson";

/*
 * `@tearleads/core` holds its keying verifiers to limits this package and
 * `@tearleads/validators` own. Its copy (`keying/limits.rs`) is read here, so
 * a limit that changes on one side and not the other fails this test.
 */

const KEYING = resolve(
  import.meta.dir,
  "../../../../core/crates/tearleads-core/src/keying",
);

/** Every `pub const NAME: type = <literal>;` of a Rust source, by name. */
function rustConstants(file: string): Map<string, number | string> {
  const source = readFileSync(resolve(KEYING, file), "utf8");
  const constants = new Map<string, number | string>();
  const declaration =
    /^pub const ([A-Z0-9_]+): [^=]+=\s+(?:"([^"\\]*)"|([0-9_]+));$/gm;
  for (const [, name, text, digits] of source.matchAll(declaration)) {
    if (name === undefined) continue;
    constants.set(name, text ?? Number((digits ?? "").replaceAll("_", "")));
  }
  return constants;
}

test("every limit the core mirrors has the value its owner gives it", () => {
  const mirrored = rustConstants("limits.rs");
  const owned = new Map<string, unknown>([
    ...Object.entries(validatorLimits),
    ...Object.entries(artifactLimits),
    ["MAX_DOCUMENT_PEER_FRONTIERS", MAX_DOCUMENT_PEER_FRONTIERS],
    ["PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT", PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT],
  ]);

  // A constant written any other way than one literal is not read, and would
  // go unchecked: all but the one derived constant must be read.
  const source = readFileSync(resolve(KEYING, "limits.rs"), "utf8");
  const declared = [...source.matchAll(/^pub const ([A-Z0-9_]+):/gm)].map(
    ([, name]) => name,
  );
  expect(declared.filter((name) => !mirrored.has(name ?? ""))).toEqual([
    "MAX_KEYING_ARTIFACT_JSON_BYTES",
  ]);
  expect(mirrored.size).toBeGreaterThan(40);

  for (const [name, value] of mirrored) {
    expect([name, owned.get(name)]).toEqual([name, value]);
  }
});

test("the core's content record suite is this package's", () => {
  expect(rustConstants("enums.rs").get("CONTENT_RECORD_ENCRYPTION_SUITE")).toBe(
    CONTENT_RECORD_ENCRYPTION_SUITE,
  );
});
