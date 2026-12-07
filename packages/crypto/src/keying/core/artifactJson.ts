import { JsValueKind } from "@tearleads/core";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { MAX_CANONICAL_JSON_DEPTH } from "./canonical";

/*
 * An untrusted artifact crosses into `@tearleads/core` as JSON text, and a
 * keying verifier there must refuse what its TypeScript refused, in the same
 * order. A JSON text cannot say everything a JavaScript value can be:
 * `undefined`, negative zero, a number that is not finite, a string with a
 * lone surrogate, an object that is not plain. So the text holds a stand-in
 * at each such value, and a note beside the text names it. The core reads
 * the artifact through its notes, as the value it was.
 *
 * `@tearleads/core` never gives back memory a request grew it to, so what one
 * request may carry is bounded here, before it crosses:
 *
 * - Each adapter states the longest JSON text an artifact of its kind has
 *   when every collection in it is at its `@tearleads/validators` limit, and
 *   refuses a longer one with the refusal an artifact over those limits gets.
 *   What a note carries, its path and the code units of a string, counts
 *   toward the bound as text does.
 * - No bound is above `MAX_KEYING_ARTIFACT_JSON_LENGTH`, and no artifact holds
 *   more than `MAX_KEYING_ARTIFACT_VALUES` values or needs more than
 *   `MAX_KEYING_ARTIFACT_NOTES` notes.
 * - An artifact whose size has no limit does not cross whole.
 *
 * packages/core/README.md states the memory these bounds permit.
 */

/**
 * The longest JSON text one keying request carries, in UTF-16 code units: at
 * most 1.5 MiB of UTF-8. The largest artifact a client writes is a write
 * header that cites `MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS` manifests,
 * about 430 KiB.
 */
export const MAX_KEYING_ARTIFACT_JSON_LENGTH = 512 * 1024;

/**
 * The most values (scalars, arrays, and objects) one artifact holds. The core
 * builds a node for each, and a node is larger than the text of a short
 * value, so the text's length alone would not bound what a request costs.
 */
export const MAX_KEYING_ARTIFACT_VALUES = 32 * 1024;

/**
 * The most notes one artifact carries. An honest artifact needs none; one
 * that needs more than these is refused as oversized.
 */
export const MAX_KEYING_ARTIFACT_NOTES = 64;

/** What an adapter allows an artifact of its kind to be. */
export interface KeyingArtifactBound {
  /**
   * The longest JSON text of such an artifact, in UTF-16 code units, with
   * the code units its notes carry counted in.
   */
  readonly maxLength: number;
  /** Throws the refusal an artifact over the bound gets. */
  readonly refuseOversize: () => never;
}

/**
 * One value the JSON text cannot say: where it is, and what it was. `utf16`
 * is the code units of a string with a lone surrogate, two bytes each, high
 * byte first: the core compares and sorts such strings by them, as JavaScript
 * does, where the stand-ins of two different strings can be one text.
 */
interface JsValueNote {
  readonly path: string[];
  readonly kind: JsValueKind;
  readonly utf16?: Uint8Array;
}

/** An artifact as it crosses: `ArtifactJson` of `@tearleads/core`. */
export interface ArtifactJson {
  readonly json: string;
  readonly notes: JsValueNote[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Scan {
  readonly bound: KeyingArtifactBound;
  readonly notes: JsValueNote[];
  /** Where the scan is. Empty at the artifact itself. */
  readonly path: string[];
  values: number;
  /**
   * The least the artifact's text can be so far, in UTF-16 code units: the
   * strings and property names met, which JSON writes no shorter than they
   * are. An artifact over its bound is refused as soon as this is, before
   * more of it is read or any of it is written.
   */
  least: number;
  /**
   * The code units the notes carry, which count toward the bound too: each
   * note's path, and the string of a note that carries one.
   */
  carried: number;
}

function note(
  scan: Scan,
  kind: JsValueKind,
  key?: string,
  utf16?: Uint8Array,
): void {
  if (scan.notes.length >= MAX_KEYING_ARTIFACT_NOTES) {
    scan.bound.refuseOversize();
  }
  const path = key === undefined ? [...scan.path] : [...scan.path, key];
  // A note spells its whole path, and a property the text leaves out is
  // spelled nowhere else, so every segment counts toward the bound.
  for (const segment of path) {
    scan.carried += segment.length;
  }
  count(scan, 0);
  scan.notes.push(utf16 === undefined ? { path, kind } : { path, kind, utf16 });
}

/** Counts `units` more code units of text toward the artifact's bound. */
function count(scan: Scan, units: number): void {
  scan.least += units;
  if (scan.least + scan.carried > scan.bound.maxLength) {
    scan.bound.refuseOversize();
  }
}

/** The code units of `text`, two bytes each, high byte first. */
function codeUnits(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(index * 2, text.charCodeAt(index));
  }
  return bytes;
}

function standInForArray(value: readonly unknown[], scan: Scan): Json[] {
  const items: Json[] = [];
  // A hole reads as undefined, as it does to every reader of the array.
  for (let index = 0; index < value.length; index += 1) {
    scan.path.push(String(index));
    items.push(standIn(value[index], scan));
    scan.path.pop();
  }
  return items;
}

function standInForObject(
  value: Record<string, unknown>,
  scan: Scan,
): { [key: string]: Json } {
  const keys = Object.keys(value);
  const entries: [string, Json][] = [];
  for (const key of keys) {
    count(scan, key.length);
    if (!key.isWellFormed()) {
      note(scan, JsValueKind.ILL_FORMED_KEY, key.toWellFormed());
      continue;
    }
    scan.path.push(key);
    entries.push([key, standIn(value[key], scan)]);
    scan.path.pop();
  }
  // JSON leaves these out, but a reader that lists an object's own property
  // names, as assertExactKeys does, sees them.
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== keys.length) {
    for (const name of names) {
      if (!Object.prototype.propertyIsEnumerable.call(value, name)) {
        note(scan, JsValueKind.HIDDEN_KEY, name.toWellFormed());
      }
    }
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    note(scan, JsValueKind.HIDDEN_KEY, String(symbol).toWellFormed());
  }
  // `fromEntries` defines own properties, so a "__proto__" key stays a key.
  return Object.fromEntries(entries);
}

/** The number written for `value`: itself, or its stand-in and a note. */
function standInForNumber(value: number, scan: Scan): Json {
  if (!Number.isFinite(value)) {
    note(scan, JsValueKind.NON_FINITE_NUMBER);
    return null;
  }
  if (Object.is(value, -0)) {
    note(scan, JsValueKind.NEGATIVE_ZERO);
    return 0;
  }
  return value;
}

/** The string written for `value`: itself, or its stand-in and a note. */
function standInForString(value: string, scan: Scan): string {
  count(scan, value.length);
  if (value.isWellFormed()) {
    return value;
  }
  // The note carries the string as well, so the string counts twice.
  scan.carried += value.length;
  count(scan, 0);
  note(scan, JsValueKind.ILL_FORMED_STRING, undefined, codeUnits(value));
  return value.toWellFormed();
}

/**
 * The JSON value written for `value`: itself, or its stand-in and a note.
 * Each property is read once, and what is returned holds plain data only, so
 * the text written from it is the text of exactly what was scanned.
 */
function standIn(value: unknown, scan: Scan): Json {
  scan.values += 1;
  if (scan.values > MAX_KEYING_ARTIFACT_VALUES) {
    scan.bound.refuseOversize();
  }
  if (typeof value === "string") {
    return standInForString(value, scan);
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return standInForNumber(value, scan);
  }
  if (value === undefined) {
    note(scan, JsValueKind.UNDEFINED);
    return null;
  }
  const isArray = Array.isArray(value);
  if (!isArray && !isPlainObject(value)) {
    note(scan, JsValueKind.NOT_JSON);
    return null;
  }
  // A value that contains itself is, sooner or later, too deep.
  if (scan.path.length >= MAX_CANONICAL_JSON_DEPTH) {
    note(scan, JsValueKind.TOO_DEEP);
    return null;
  }
  return isArray ? standInForArray(value, scan) : standInForObject(value, scan);
}

/**
 * Writes `value` as the artifact a keying request carries: its JSON text and
 * a note for each value the text holds a stand-in for, in the order a walk of
 * `value` meets them. Refuses, as `bound` says to, an artifact whose text is
 * longer than the bound, or that holds more values or needs more notes than
 * any keying request carries. One whose strings alone are over the bound is
 * refused before its text is written.
 */
export function encodeArtifactJson(
  value: unknown,
  bound: KeyingArtifactBound,
): ArtifactJson {
  // Written so that a bound that is no number is refused too.
  if (
    !(
      bound.maxLength >= 0 && bound.maxLength <= MAX_KEYING_ARTIFACT_JSON_LENGTH
    )
  ) {
    throw new Error(
      `a keying artifact bound may be at most ${MAX_KEYING_ARTIFACT_JSON_LENGTH}`,
    );
  }
  const scan: Scan = {
    bound,
    notes: [],
    path: [],
    values: 0,
    least: 0,
    carried: 0,
  };
  const json = JSON.stringify(standIn(value, scan));
  if (json.length + scan.carried > bound.maxLength) {
    bound.refuseOversize();
  }
  return { json, notes: scan.notes };
}
