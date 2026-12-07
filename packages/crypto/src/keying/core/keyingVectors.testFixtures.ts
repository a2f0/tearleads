import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { JsValueKind } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import { PrincipalPolicyValidationError } from "../../principalState/principalPolicyValidationError";
import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "./artifactJson";
import { serializeKeyingCanonicalJson } from "./canonical";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import { KeyingVerificationError } from "./verificationError";

/*
 * Keying vectors: what a TypeScript verifier answers, recorded so that its
 * port in `@tearleads/core` is held to the same answers.
 *
 * A vector file has one JSON object a line: an operation's name, its
 * arguments as the artifact they cross into the core as (JSON, and a note for
 * each value JSON cannot say), and what the operation answered. `cargo test`
 * replays the file through the port (`keying/vectors.rs`), and the test that
 * wrote the file keeps holding this package to it, through the TypeScript
 * while that is what runs and through the adapter once the port has replaced
 * it.
 *
 * Record a file from the TypeScript before porting it:
 *
 *   KEYING_VECTORS=record bun test <the vector test>
 *
 * and commit it with the port. Nothing else writes a vector file.
 */

const VECTOR_ROOT = resolve(
  import.meta.dir,
  "../../../../core/crates/tearleads-core/src/keying/vectors",
);

/** One operation and its arguments. */
export interface KeyingVectorCase {
  /** Names the case where a replay fails. Unique in its file. */
  readonly name: string;
  readonly op: string;
  /**
   * The operation's arguments, by name. A value may be what JSON cannot say:
   * it crosses, and is recorded, as its stand-in and a note.
   */
  readonly args: Record<string, unknown>;
}

/**
 * The operations of a vector file, by name. Each declares the arguments its
 * own cases give it; a case is not checked against them.
 */
export type KeyingVectorOperations = Record<string, (args: never) => unknown>;

const VECTOR_BOUND = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: (): never => {
    throw new Error("a keying vector is larger than a keying request");
  },
};

/** How a vector spells a note's kind: the proto name in lower case. */
function noteKindName(kind: JsValueKind): string {
  return JsValueKind[kind].toLowerCase();
}

/**
 * What an operation answered, as the end of a vector's line: `"ok"` with the
 * canonical JSON of the value it returned, or `"refused"` with the class,
 * code, and message of what it threw. A value the canonical serializer
 * refuses is recorded as that refusal, which is what the verifier that
 * returned it meets one step later. A message is recorded as the core can
 * spell it, with U+FFFD in place of a lone surrogate.
 */
async function answerOf(run: () => unknown): Promise<string> {
  try {
    const value = (await run()) as KeyingCanonicalJson;
    return `"ok":${JSON.stringify(serializeKeyingCanonicalJson(value))}`;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    const refused =
      error instanceof KeyingVerificationError
        ? ["verification", error.code]
        : error instanceof PrincipalPolicyValidationError
          ? ["principal_policy_validation", error.code]
          : ["error", ""];
    return `"refused":${JSON.stringify([...refused, error.message.toWellFormed()])}`;
  }
}

async function vectorLine(
  vector: KeyingVectorCase,
  operations: KeyingVectorOperations,
): Promise<string> {
  const operation = operations[vector.op];
  if (!operation) {
    throw new Error(`no operation ${vector.op} for vector ${vector.name}`);
  }
  const args = encodeArtifactJson(vector.args, VECTOR_BOUND);
  const notes = args.notes.map(({ path, kind, utf16 }) => ({
    path,
    kind: noteKindName(kind),
    // The code units of a string with a lone surrogate, in hex.
    ...(utf16 === undefined ? {} : { utf16: bytesToHex(utf16) }),
  }));
  // The arguments are written as the JSON they cross as, not as a string of it.
  return [
    `{"name":${JSON.stringify(vector.name)}`,
    `"op":${JSON.stringify(vector.op)}`,
    `"args":${args.json}`,
    ...(notes.length === 0 ? [] : [`"notes":${JSON.stringify(notes)}`]),
    `${await answerOf(() => operation(vector.args as never))}}`,
  ].join(",");
}

/**
 * Holds the vector file at `file` (a path under the core's
 * `keying/vectors/`) to what `operations` answer for `cases` now. `header` is
 * the file's comment: what the vectors are of, and the TypeScript and commit
 * they were recorded from.
 *
 * With `KEYING_VECTORS=record` the file is written instead.
 */
export async function expectKeyingVectorFile(
  file: string,
  header: readonly string[],
  cases: readonly KeyingVectorCase[],
  operations: KeyingVectorOperations,
): Promise<void> {
  const names = new Set(cases.map((vector) => vector.name));
  expect(names.size).toBe(cases.length);

  const lines = [
    ...header.map((line) => `# ${line}`),
    "# One vector a line: an operation, its arguments as the artifact they",
    "# cross as, and what the TypeScript answered. Written by",
    "# packages/crypto/src/keying/core/keyingVectors.testFixtures.ts; do not edit.",
  ];
  for (const vector of cases) {
    lines.push(await vectorLine(vector, operations));
  }
  const text = `${lines.join("\n")}\n`;

  const path = resolve(VECTOR_ROOT, file);
  const { KEYING_VECTORS } = process.env;
  if (KEYING_VECTORS === "record") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return;
  }
  const recorded = readFileSync(path, "utf8").split("\n");
  const current = text.split("\n");
  // Line by line, so that a failure shows the vector and not the file.
  for (const [index, line] of current.entries()) {
    expect(line).toBe(recorded[index] ?? "");
  }
  expect(current.length).toBe(recorded.length);
}
