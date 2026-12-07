import { describe, expect, test } from "bun:test";
import { JsValueKind } from "@tearleads/core";
import {
  encodeArtifactJson,
  type KeyingArtifactBound,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
  MAX_KEYING_ARTIFACT_NOTES,
  MAX_KEYING_ARTIFACT_VALUES,
} from "./artifactJson";

class Oversized extends Error {}

const bound: KeyingArtifactBound = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: () => {
    throw new Oversized();
  },
};

function encode(value: unknown) {
  return encodeArtifactJson(value, bound);
}

/** The notes of `value`, each as its path and the name of its kind. */
function notesOf(value: unknown): [string, string][] {
  return encode(value).notes.map(({ path, kind }) => [
    path.join("/"),
    JsValueKind[kind],
  ]);
}

describe("an artifact JSON can say", () => {
  test("crosses as its JSON text with no note", () => {
    const value = {
      b: [1, 1.5, -1, 1e21, "text", "\u{1f600}", true, null],
      a: { nested: {}, list: [] },
    };
    expect(encode(value)).toEqual({ json: JSON.stringify(value), notes: [] });
    expect(encode("text")).toEqual({ json: '"text"', notes: [] });
    expect(encode(null)).toEqual({ json: "null", notes: [] });
  });

  test("keeps a __proto__ key as a key", () => {
    const value: unknown = JSON.parse('{"__proto__":{"a":1},"b":2}');
    expect(encode(value)).toEqual({
      json: '{"__proto__":{"a":1},"b":2}',
      notes: [],
    });
  });

  test("is written from one read of each property", () => {
    let reads = 0;
    const value = {
      get counted() {
        reads += 1;
        return reads === 1 ? "first" : Number.NaN;
      },
    };
    expect(encode(value)).toEqual({ json: '{"counted":"first"}', notes: [] });
    expect(reads).toBe(1);
  });

  test("is not rewritten by a toJSON method", () => {
    const value = { a: 1, toJSON: () => ({ forged: true }) };
    expect(encode(value)).toEqual({
      json: '{"a":1,"toJSON":null}',
      notes: [{ path: ["toJSON"], kind: JsValueKind.NOT_JSON }],
    });
  });
});

describe("a value JSON cannot say", () => {
  test("crosses as its stand-in and a note of what it was", () => {
    const cases: readonly (readonly [unknown, string, JsValueKind])[] = [
      [undefined, "null", JsValueKind.UNDEFINED],
      [-0, "0", JsValueKind.NEGATIVE_ZERO],
      [Number.NaN, "null", JsValueKind.NON_FINITE_NUMBER],
      [Number.POSITIVE_INFINITY, "null", JsValueKind.NON_FINITE_NUMBER],
      [Number.NEGATIVE_INFINITY, "null", JsValueKind.NON_FINITE_NUMBER],
      [1n, "null", JsValueKind.NOT_JSON],
      [Symbol("s"), "null", JsValueKind.NOT_JSON],
      [() => 1, "null", JsValueKind.NOT_JSON],
      [new Date(0), "null", JsValueKind.NOT_JSON],
      [new Map(), "null", JsValueKind.NOT_JSON],
      [new (class Thing {})(), "null", JsValueKind.NOT_JSON],
      ["a\ud800b", '"a\ufffdb"', JsValueKind.ILL_FORMED_STRING],
      ["\udc00\ud800", '"\ufffd\ufffd"', JsValueKind.ILL_FORMED_STRING],
    ];
    for (const [value, json, kind] of cases) {
      expect(encode(value)).toEqual({ json, notes: [{ path: [], kind }] });
      expect(encode({ at: [value] })).toEqual({
        json: `{"at":[${json}]}`,
        notes: [{ path: ["at", "0"], kind }],
      });
    }
  });

  test("keeps a string's length when its lone surrogates are replaced", () => {
    const text = "a\ud800\u{1f600}\udfff";
    const standIn: unknown = JSON.parse(encode(text).json);
    expect(typeof standIn === "string" && standIn.length).toBe(text.length);
  });

  test("notes an array's hole as undefined", () => {
    expect(encode(new Array(2).fill("a", 1))).toEqual({
      json: '[null,"a"]',
      notes: [{ path: ["0"], kind: JsValueKind.UNDEFINED }],
    });
  });

  test("leaves out and notes the properties JSON does not write", () => {
    const value = Object.defineProperty(
      { kept: 1, "bad\ud800": 2, [Symbol("mark")]: 3 },
      "quiet",
      { value: 4, enumerable: false },
    );
    expect(encode(value).json).toBe('{"kept":1}');
    expect(notesOf(value)).toEqual([
      ["bad\ufffd", "ILL_FORMED_KEY"],
      ["quiet", "HIDDEN_KEY"],
      ["Symbol(mark)", "HIDDEN_KEY"],
    ]);
  });

  test("is noted in the order a walk of the artifact meets it", () => {
    const value = {
      z: undefined,
      a: [Number.NaN, { y: -0, "k\ud800": 1, b: "\ud800" }],
      m: new Map(),
    };
    expect(notesOf(value)).toEqual([
      ["z", "UNDEFINED"],
      ["a/0", "NON_FINITE_NUMBER"],
      ["a/1/y", "NEGATIVE_ZERO"],
      ["a/1/k\ufffd", "ILL_FORMED_KEY"],
      ["a/1/b", "ILL_FORMED_STRING"],
      ["m", "NOT_JSON"],
    ]);
    // Keys that are array indexes come first, as `Object.keys` lists them.
    expect(notesOf({ b: undefined, 1: undefined })).toEqual([
      ["1", "UNDEFINED"],
      ["b", "UNDEFINED"],
    ]);
  });
});

/** `depth` arrays, one inside the other. */
function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
}

describe("an artifact nested too deep", () => {
  test("crosses whole at the deepest canonical JSON allows", () => {
    expect(encode(nested(128))).toEqual({
      json: JSON.stringify(nested(128)),
      notes: [],
    });
  });

  test("is cut off one level deeper, and noted there", () => {
    const { json, notes } = encode(nested(129));
    expect(json).toBe(`${"[".repeat(128)}null${"]".repeat(128)}`);
    expect(notes).toEqual([
      { path: new Array(128).fill("0"), kind: JsValueKind.TOO_DEEP },
    ]);
  });

  test("ends the walk of a value that contains itself", () => {
    const value: { self?: unknown; other: number } = { other: 1 };
    value.self = value;
    const { notes } = encode(value);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.kind).toBe(JsValueKind.TOO_DEEP);
    expect(notes[0]?.path).toEqual(new Array(128).fill("self"));
  });
});

describe("what a keying request may carry", () => {
  test("is at most the adapter's bound of JSON text", () => {
    const tight = { ...bound, maxLength: 10 };
    expect(encodeArtifactJson("12345678", tight).json).toBe('"12345678"');
    expect(() => encodeArtifactJson("123456789", tight)).toThrow(Oversized);
    // The text is measured, not the value: an escape counts as it is written.
    expect(() => encodeArtifactJson("1234567\n", tight)).toThrow(Oversized);
  });

  test("is never more than the ceiling, whatever an adapter asks", () => {
    const loose = { ...bound, maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH + 1 };
    expect(() => encodeArtifactJson(null, loose)).toThrow(
      "a keying artifact bound may be at most 524288",
    );
    const atCeiling = "a".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH - 2);
    expect(encode(atCeiling).json).toHaveLength(
      MAX_KEYING_ARTIFACT_JSON_LENGTH,
    );
    expect(() => encode(`${atCeiling}a`)).toThrow(Oversized);
  });

  test("is at most the ceiling of values, counted before any is written", () => {
    // The array is one value, and each item one more.
    expect(
      encode(new Array(MAX_KEYING_ARTIFACT_VALUES - 1).fill(0)).notes,
    ).toEqual([]);
    expect(() => encode(new Array(MAX_KEYING_ARTIFACT_VALUES).fill(0))).toThrow(
      Oversized,
    );
    // An array of holes a billion long is refused at the ceiling, not walked.
    expect(() => encode(new Array(1e9))).toThrow(Oversized);
  });

  test("is at most the ceiling of notes", () => {
    const most = new Array(MAX_KEYING_ARTIFACT_NOTES).fill(-0);
    expect(encode(most).notes).toHaveLength(MAX_KEYING_ARTIFACT_NOTES);
    expect(() => encode([...most, -0])).toThrow(Oversized);
  });
});
