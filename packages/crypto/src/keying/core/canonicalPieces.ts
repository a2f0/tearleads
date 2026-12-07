import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";

/*
 * `@tearleads/core` copies each request into memory it never gives back, so
 * what is handed to it has to stay small whatever a caller hashes: a document
 * update's ciphertext is megabytes in one string, and a write header may cite
 * thousands of manifests. A value whose JSON text is over the limit below is
 * therefore written as its parts, and the core is handed only parts within
 * the limit.
 *
 * The core still writes every part it is handed: each number, and each
 * string, array, or object whose text fits. Around those, this module writes
 * what is left of a value too long to hand over: an array's brackets and
 * commas, an object's braces and its keys in `compareCanonicalStrings` order,
 * and a string too long by itself. A key or such a string is spelled by
 * `JSON.stringify`, which is the spelling the core is held to.
 */

/**
 * The longest JSON text handed to the core in one request, in UTF-16 code
 * units: at most 192 KiB of UTF-8.
 */
export const MAX_INLINE_JSON_LENGTH = 64 * 1024;

interface Writer {
  /** Returns the canonical form of a JSON text within the limit. */
  readonly canonicalize: (json: string) => string;
  readonly limit: number;
  /** The canonical text so far, in order. */
  readonly pieces: string[];
  /** The length of each container's JSON text, measured once. */
  readonly lengths: WeakMap<object, number>;
}

/** One item of an array, or one entry of an object behind its quoted key. */
interface Member {
  /** Empty for an array's item; `"key":` for an object's entry. */
  readonly prefix: string;
  readonly value: KeyingCanonicalJson;
}

function isContainer(
  value: KeyingCanonicalJson,
): value is
  | readonly KeyingCanonicalJson[]
  | { readonly [key: string]: KeyingCanonicalJson } {
  return typeof value === "object" && value !== null;
}

/**
 * The length of `value`'s JSON text. A container's is the sum of its
 * members', kept so that a value nested in many long containers is measured
 * once and not once for each of them.
 */
function jsonLength(value: KeyingCanonicalJson, writer: Writer): number {
  if (!isContainer(value)) {
    return JSON.stringify(value).length;
  }
  const known = writer.lengths.get(value);
  if (known !== undefined) {
    return known;
  }
  // The brackets, then each member and the comma before all but the first.
  let length = 2;
  if (Array.isArray(value)) {
    const items: readonly KeyingCanonicalJson[] = value;
    for (const item of items) {
      length += jsonLength(item, writer) + 1;
    }
    length -= items.length === 0 ? 0 : 1;
  } else {
    const entries = Object.entries(value);
    for (const [key, item] of entries) {
      length += JSON.stringify(key).length + jsonLength(item, writer) + 2;
    }
    length -= entries.length === 0 ? 0 : 1;
  }
  writer.lengths.set(value, length);
  return length;
}

/**
 * Writes a container too long to hand over: its members in order, with as
 * many neighbours in one request as fit. A run of members is handed over as
 * a container of its own, and written without that container's brackets.
 */
function writeMembers(
  members: readonly Member[],
  open: string,
  close: string,
  writer: Writer,
): void {
  const { limit, pieces } = writer;
  const brackets = open.length + close.length;
  let run: string[] = [];
  // The length of the text the run is handed over as, brackets included.
  let runLength = brackets;
  let separator = "";
  const writeRun = () => {
    if (run.length === 0) {
      return;
    }
    const canonical = writer.canonicalize(`${open}${run.join(",")}${close}`);
    pieces.push(separator, canonical.slice(open.length, -close.length));
    separator = ",";
    run = [];
    runLength = brackets;
  };

  pieces.push(open);
  for (const { prefix, value } of members) {
    const length = prefix.length + jsonLength(value, writer);
    if (brackets + length > limit) {
      // Too long to be a run even alone: written by itself, behind its key.
      writeRun();
      pieces.push(separator, prefix);
      separator = ",";
      writeValue(value, writer);
      continue;
    }
    // One more for the comma when the run already has a member.
    const grown = runLength + length + (run.length === 0 ? 0 : 1);
    if (grown > limit) {
      writeRun();
    }
    runLength += length + (run.length === 0 ? 0 : 1);
    run.push(prefix + JSON.stringify(value));
  }
  writeRun();
  pieces.push(close);
}

/**
 * Writes `value`. `text` is its JSON text when the caller already has it. A
 * value is turned into text only where it is written, so one nested in many
 * long containers is not spelled out again for each.
 */
function writeValue(
  value: KeyingCanonicalJson,
  writer: Writer,
  text?: string,
): void {
  if (!isContainer(value)) {
    const spelled = text ?? JSON.stringify(value);
    // A string too long to hand over is spelled here. A number or a literal
    // is never long; the core spells it whatever the limit.
    writer.pieces.push(
      typeof value === "string" && spelled.length > writer.limit
        ? spelled
        : writer.canonicalize(spelled),
    );
    return;
  }
  if (jsonLength(value, writer) <= writer.limit) {
    writer.pieces.push(writer.canonicalize(text ?? JSON.stringify(value)));
    return;
  }
  if (Array.isArray(value)) {
    const items: readonly KeyingCanonicalJson[] = value;
    writeMembers(
      items.map((item) => ({ prefix: "", value: item })),
      "[",
      "]",
      writer,
    );
    return;
  }
  const entries = Object.entries(value).sort(([left], [right]) =>
    compareCanonicalStrings(left, right),
  );
  writeMembers(
    entries.map(([key, item]) => ({
      prefix: `${JSON.stringify(key)}:`,
      value: item,
    })),
    "{",
    "}",
    writer,
  );
}

/**
 * Canonical JSON of `value`, which the guard accepted and whose JSON text is
 * `json`, as the pieces it is written in: joined in order, they are the
 * canonical text. `canonicalize` is the core, and is handed no text longer
 * than `limit` unless a single number is.
 */
export function canonicalJsonPieces(
  value: KeyingCanonicalJson,
  json: string,
  canonicalize: (json: string) => string,
  limit: number = MAX_INLINE_JSON_LENGTH,
): string[] {
  const writer: Writer = {
    canonicalize,
    limit,
    pieces: [],
    lengths: new WeakMap(),
  };
  if (isContainer(value)) {
    // The text of a long container is of no use: its parts are what is written.
    writer.lengths.set(value, json.length);
    writeValue(value, writer);
  } else {
    writeValue(value, writer, json);
  }
  return writer.pieces;
}
