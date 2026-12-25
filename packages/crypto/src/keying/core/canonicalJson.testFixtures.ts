import * as fc from "fast-check";

/*
 * Arbitrary canonical JSON for parity tests, weighted toward what canonical
 * JSON gets wrong if it is written carelessly: keys whose UTF-16 order differs
 * from their UTF-8 order, strings JSON has to escape, and numbers whose
 * shortest spelling switches to an exponent.
 */

const EDGE_CHARACTERS = [
  "a",
  "b",
  "A",
  "0",
  "1",
  "9",
  "_",
  "-",
  " ",
  '"',
  "\\",
  "/",
  "\u0000",
  "\u0008",
  "\t",
  "\n",
  "\u000b",
  "\u000c",
  "\r",
  "\u001f",
  "\u007f",
  "\u0080",
  "\u009f",
  "ä",
  "́",
  " ",
  " ",
  "퟿",
  "",
  "￿",
  "\u{10000}",
  "\u{1f600}",
  "\u{10ffff}",
];

const EDGE_KEYS = [
  "",
  "__proto__",
  "constructor",
  "toString",
  "toJSON",
  "hasOwnProperty",
  "length",
  "0",
  "1",
  "9",
  "10",
  "01",
  "-1",
  "1.5",
  "domain",
  "payload",
];

export const EDGE_NUMBERS = [
  0,
  1,
  -1,
  0.1,
  0.1 + 0.2,
  1 / 3,
  1e21,
  1e21 - 65536,
  1.5e21,
  1e-6,
  1e-7,
  1.5e-7,
  5e-324,
  2.2250738585072014e-308,
  2.225073858507201e-308,
  1.7976931348623157e308,
  -1.7976931348623157e308,
  2 ** 53,
  2 ** 53 + 2,
  -(2 ** 53),
  2 ** 63,
  2 ** 64,
  123456789012345680000,
  4.35,
  2.675,
];

const edgeText = fc
  .array(fc.constantFrom(...EDGE_CHARACTERS), { maxLength: 6 })
  .map((characters) => characters.join(""));

/** Any well-formed string. */
export const wellFormedText = fc.oneof(
  edgeText,
  fc.string({ unit: "binary", maxLength: 12 }),
  fc.string({ maxLength: 12 }),
);

/** Any string, lone surrogates included. */
export const anyText = fc
  .array(
    fc.oneof(
      fc.integer({ min: 0, max: 0xffff }),
      fc.integer({ min: 0xd800, max: 0xdfff }),
      fc.integer({ min: 0, max: 0xa0 }),
    ),
    { maxLength: 12 },
  )
  .map((units) => String.fromCharCode(...units));

const key = fc.oneof(fc.constantFrom(...EDGE_KEYS), wellFormedText);

/**
 * The most code units `JSON.stringify` spells a double in: a sign, `0.`, five
 * zeros, and seventeen digits, as in `-0.0000010032779246583351`. Below 1e-6
 * the spelling turns to an exponent, which is at most 24 code units
 * (`-2.2250738585072014e-308`), and an integer below 1e21 is at most 22.
 */
export const MAX_NUMBER_TEXT_LENGTH = 25;

/** The power of ten at each edge of a notation, and of the format. */
const NOTATION_EXPONENTS = [
  -324, -308, -300, -9, -8, -7, -6, -5, -4, -1, 0, 15, 16, 17, 19, 20, 21, 22,
  300, 307,
];

/**
 * A double beside a power of ten where its spelling changes: most have
 * seventeen digits, so those from 1e-6 to 1e-5 are the longest spellings
 * there are, and those on either side of 1e-6 and of 1e21 are written with
 * and without an exponent.
 */
const notationEdgeNumber = fc
  .tuple(
    fc.double({ min: 1, max: 10, maxExcluded: true, noNaN: true }),
    fc.constantFrom(...NOTATION_EXPONENTS),
    fc.boolean(),
  )
  .map(([digits, exponent, negative]) => {
    const value = Number(`${digits}e${exponent}`);
    return negative ? -value : value;
  })
  .filter((value) => Number.isFinite(value) && value !== 0);

/** A finite double other than negative zero. */
export const canonicalNumber = fc
  .oneof(
    fc.constantFrom(...EDGE_NUMBERS),
    notationEdgeNumber,
    fc.integer(),
    fc.integer({ min: -1000, max: 1000 }).map((value) => value / 100),
    fc.maxSafeInteger(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
  )
  .filter((value) => !Object.is(value, -0));

function objectOf<T>(
  value: fc.Arbitrary<T>,
  maxLength: number,
): fc.Arbitrary<Record<string, T>> {
  // `fromEntries` defines own properties, so "__proto__" stays a key.
  return fc
    .array(fc.tuple(key, value), { maxLength })
    .map((entries) => Object.fromEntries(entries));
}

/** Any canonical JSON value, nested a few levels. */
export const canonicalJson: fc.Arbitrary<unknown> = fc.letrec<{
  value: unknown;
}>((tie) => ({
  value: fc.oneof(
    { maxDepth: 4, depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    canonicalNumber,
    wellFormedText,
    fc.array(tie("value"), { maxLength: 5 }),
    objectOf(tie("value"), 6),
  ),
})).value;

/** One thing canonical JSON refuses, as a value. */
export const refusedValue: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    1n,
    Symbol.for("canonical"),
    "\ud800",
    "lone\udfffsurrogate",
  ),
  fc.constant(null).map(() => new Date(0)),
  fc.constant(null).map(() => new Map()),
  fc.constant(null).map(() => () => null),
  fc.constant(null).map(() => ({ "key\ud800": 1 })),
  fc.constant(null).map(() => ({ missing: undefined })),
);

/**
 * `value` with `replacement` put where `steps` lead: each step picks a child
 * of the container reached so far, and the walk stops at a scalar, at an empty
 * container, or when the steps run out. Containers on the way are copied.
 */
export function replaceAt(
  value: unknown,
  steps: readonly number[],
  replacement: unknown,
): unknown {
  const [step, ...rest] = steps;
  if (step === undefined) {
    return replacement;
  }
  if (Array.isArray(value) && value.length > 0) {
    const index = step % value.length;
    return value.map((item: unknown, itemIndex) =>
      itemIndex === index ? replaceAt(item, rest, replacement) : item,
    );
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length > 0) {
      const index = step % entries.length;
      return Object.fromEntries(
        entries.map(([entryKey, item], entryIndex) => [
          entryKey,
          entryIndex === index ? replaceAt(item, rest, replacement) : item,
        ]),
      );
    }
  }
  return replacement;
}
