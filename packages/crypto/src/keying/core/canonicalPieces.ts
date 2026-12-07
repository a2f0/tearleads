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
}

/** One item of an array, or one entry of an object behind its quoted key. */
interface Member {
  /** Empty for an array's item; `"key":` for an object's entry. */
  readonly prefix: string;
  readonly value: KeyingCanonicalJson;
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
    const text = JSON.stringify(value);
    const length = prefix.length + text.length;
    if (brackets + length > limit) {
      // Too long to be a run even alone: written by itself, behind its key.
      writeRun();
      pieces.push(separator, prefix);
      separator = ",";
      writeValue(value, text, writer);
      continue;
    }
    // One more for the comma when the run already has a member.
    const grown = runLength + length + (run.length === 0 ? 0 : 1);
    if (grown > limit) {
      writeRun();
    }
    runLength += length + (run.length === 0 ? 0 : 1);
    run.push(prefix + text);
  }
  writeRun();
  pieces.push(close);
}

/** Writes `value`, whose JSON text is `text`. */
function writeValue(
  value: KeyingCanonicalJson,
  text: string,
  writer: Writer,
): void {
  if (text.length <= writer.limit) {
    writer.pieces.push(writer.canonicalize(text));
    return;
  }
  if (typeof value === "string") {
    writer.pieces.push(text);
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
  if (value !== null && typeof value === "object") {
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
    return;
  }
  // A number or a literal is never long; the core spells it whatever the limit.
  writer.pieces.push(writer.canonicalize(text));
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
  const writer: Writer = { canonicalize, limit, pieces: [] };
  writeValue(value, json, writer);
  return writer.pieces;
}
