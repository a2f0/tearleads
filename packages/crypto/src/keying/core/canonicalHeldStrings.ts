import type { KeyingCanonicalJson } from "./canonicalJsonTypes";

/*
 * `@tearleads/core` copies each request into memory it never gives back, so
 * what is handed to it has to stay small whatever a caller hashes: a document
 * update's ciphertext is megabytes in one string. A JSON text over the limit
 * below is therefore not handed over whole. Its long strings are held back,
 * each replaced by a short mark; the core lays out the canonical form around
 * the marks, and each held string is written where its mark is.
 *
 * A held string is written by `JSON.stringify`, which is the spelling the core
 * is held to for every string, so the bytes are those the core would have
 * written. Key order, numbers, and the domain frame stay the core's.
 */

/** The longest JSON text handed to the core whole, in UTF-16 code units. */
export const MAX_INLINE_JSON_LENGTH = 256 * 1024;

/** In a longer text, a string value at least this long is held back. */
const HELD_STRING_LENGTH = 256;

interface HeldStrings {
  /** What every mark starts with. No other string in the value holds it. */
  readonly mark: string;
  readonly strings: string[];
}

/**
 * A mark no value can hold by design: it carries 128 random bits drawn after
 * the value was fixed. It is ASCII letters, digits, and hyphens, so its
 * canonical spelling is itself between quotes.
 */
function newMark(): string {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(nonce, (byte) => byte.toString(16).padStart(2, "0"));
  return `tearleads-held-string-${hex.join("")}-`;
}

/** A copy of `value` with each long string value replaced by its mark. */
function holdStrings(
  value: KeyingCanonicalJson,
  held: HeldStrings,
): KeyingCanonicalJson {
  if (typeof value === "string") {
    if (value.length < HELD_STRING_LENGTH) {
      return value;
    }
    held.strings.push(value);
    return `${held.mark}${held.strings.length - 1}-`;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: KeyingCanonicalJson) => holdStrings(item, held));
  }
  // `fromEntries` defines own properties, so a "__proto__" key stays a key.
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, holdStrings(item, held)]),
  );
}

function fault(): never {
  throw new Error("canonical JSON could not be assembled around its strings");
}

/**
 * Canonical JSON of `value`, which the guard accepted, as the pieces it is
 * written in, in order: joined, they are the canonical text. `canonicalize`
 * is handed the JSON text of `value` with its long strings held back and
 * returns that text's canonical form, with or without a domain frame.
 *
 * Every mark must come back exactly once. Anything else means the text was
 * not laid out around the marks, and throws instead of guessing.
 */
export function canonicalJsonPieces(
  value: KeyingCanonicalJson,
  canonicalize: (json: string) => string,
): string[] {
  const held: HeldStrings = { mark: newMark(), strings: [] };
  const laidOut = canonicalize(JSON.stringify(holdStrings(value, held)));
  // Alternates the text between marks with the number each mark carries.
  const parts = laidOut.split(new RegExp(`"${held.mark}(\\d+)-"`));
  const written = new Set<number>();
  const pieces = parts.map((part, position) => {
    if (position % 2 === 0) {
      return part;
    }
    const index = Number(part);
    const text = held.strings[index];
    if (text === undefined || written.has(index)) {
      fault();
    }
    written.add(index);
    return JSON.stringify(text);
  });
  if (written.size !== held.strings.length) {
    fault();
  }
  return pieces;
}
