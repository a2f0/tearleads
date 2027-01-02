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
import {
  KeyingVerificationError,
  type KeyingVerificationResult,
} from "./verificationError";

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
 * it. An operation that only the core still has stays in its file, and only
 * `cargo test` replays it.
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

/** The header lines of a file recorded from the TypeScript the core replaced. */
export const recordedFrom = (folder: string, commit: string) =>
  [
    `Recorded from packages/crypto/src/keying/${folder} at ${commit},`,
    "before the core replaced it, under Bun 1.4.3.",
  ] as const;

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

export interface ExpectKeyingVectorFileOptions {
  /**
   * Specific fields removed from `args.crossing` since a vector file was
   * originally recorded. Every other field of `args.crossing`, its notes,
   * `args.input`, and the recorded `ok`/`refused` answer stay strictly checked.
   */
  readonly ignoredCrossingFields?: readonly string[];
  /**
   * When true, keeps a frozen pre-port `args.crossing` recording immutable
   * after the internal crossing wire format evolved, while still asserting
   * exact parity on header, name, op, `args.input` (and all non-crossing
   * args/notes), and `ok`/`refused` answers.
   */
  readonly ignoreCrossing?: boolean;
  /** The file's operations that only the core still has. */
  readonly coreOnly?: readonly string[];
}

/** The lines of a recorded file, without those of the operations in `coreOnly`. */
function recordedLines(path: string, coreOnly: readonly string[]): string[] {
  const lines = readFileSync(path, "utf8").split("\n");
  const skipped = new Set<string>();
  const kept = lines.filter((line) => {
    const op = line.startsWith("{") ? JSON.parse(line).op : null;
    if (!coreOnly.includes(op)) return true;
    skipped.add(op);
    return false;
  });
  expect([...skipped].sort()).toEqual([...coreOnly].sort());
  return kept;
}

function stripIgnoredCrossing(
  line: string,
  options: {
    readonly ignoreCrossing: boolean;
    readonly ignoredFields: ReadonlySet<string> | null;
  },
): string {
  if (line === "" || line.startsWith("#")) {
    return line;
  }
  const entry = JSON.parse(line) as {
    args?: { crossing?: Record<string, unknown>; [key: string]: unknown };
    notes?: readonly { readonly path?: readonly unknown[] }[];
    [key: string]: unknown;
  };
  const { notes: rawNotes, args: rawArgs, ...restEntry } = entry;
  let args = rawArgs;
  let notes = rawNotes;
  if (options.ignoreCrossing) {
    if (rawArgs) {
      const { crossing: _crossing, ...restArgs } = rawArgs;
      args = restArgs;
    }
    notes = rawNotes?.filter((note) => note.path?.[0] !== "crossing");
  } else if (options.ignoredFields) {
    const { ignoredFields } = options;
    const rawCrossing = rawArgs?.crossing;
    if (rawArgs && rawCrossing) {
      const crossing = Object.fromEntries(
        Object.entries(rawCrossing).filter(([key]) => !ignoredFields.has(key)),
      );
      args = { ...rawArgs, crossing };
    }
    notes = rawNotes?.filter(
      (note) =>
        !(
          note.path?.[0] === "crossing" &&
          typeof note.path[1] === "string" &&
          ignoredFields.has(note.path[1])
        ),
    );
  }
  return JSON.stringify({
    ...restEntry,
    args,
    ...(notes && notes.length > 0 ? { notes } : {}),
  });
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
  options?: ExpectKeyingVectorFileOptions,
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
  const coreOnly = options?.coreOnly ?? [];
  if (KEYING_VECTORS === "record") {
    if (coreOnly.length > 0) {
      throw new Error(`${file} holds answers that only the core still gives`);
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return;
  }
  const recorded = recordedLines(path, coreOnly);
  const current = text.split("\n");
  const ignoreCrossing = options?.ignoreCrossing ?? false;
  const ignoredFields = options?.ignoredCrossingFields?.length
    ? new Set(options.ignoredCrossingFields)
    : null;
  // Line by line, so that a failure shows the vector and not the file.
  for (const [index, line] of current.entries()) {
    const expectedLine = recorded[index] ?? "";
    if (!ignoreCrossing && !ignoredFields) {
      expect(line).toBe(expectedLine);
    } else {
      expect(
        stripIgnoredCrossing(line, { ignoreCrossing, ignoredFields }),
      ).toBe(
        stripIgnoredCrossing(expectedLine, { ignoreCrossing, ignoredFields }),
      );
    }
  }
  expect(current.length).toBe(recorded.length);
}

/**
 * Holds the vector file at `file` to what `verify` answers for each of `scenes`:
 * `answer` of the value of one it accepts, which is true unless a file records
 * more. `crossing` is what of a scene the core reads.
 */
export async function expectVerifierVectorFile<Input, Value>(
  file: string,
  header: readonly string[],
  op: string,
  scenes: readonly (readonly [name: string, scene: object])[],
  crossing: (input: Input) => unknown,
  verify: (input: Input) => Promise<KeyingVerificationResult<Value>>,
  answer: (value: Value) => unknown = () => true,
): Promise<void> {
  await expectKeyingVectorFile(
    file,
    header,
    scenes.map(([name, scene]) => ({
      name: `${op} of ${name}`,
      op,
      args: { input: scene, crossing: crossing(scene as Input) },
    })),
    {
      [op]: async ({ input }: { input: Input }) => {
        const result = await verify(input);
        if (!result.ok) throw result.error;
        return answer(result.value);
      },
    },
    { ignoreCrossing: true },
  );
}
