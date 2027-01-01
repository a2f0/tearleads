import type { KeyingVectorCase } from "./keyingVectors.testFixtures";

/*
 * Values to try a keying reader on: every JSON type, the boundaries the
 * readers draw, and what a JavaScript value can be that JSON cannot say.
 *
 * One such value is left out. An array's hole crosses as `undefined`, which
 * is what reading it gives, but `Array.prototype.map` skips a hole, so a
 * TypeScript reader that maps over an array passes a hole on where the core
 * refuses the item. No artifact has one: `JSON.parse` makes no holes.
 */

const HASH = "ab".repeat(32);
const UUID = "123e4567-e89b-42d3-a456-426614174000";

class Instance {
  readonly field = "value";
}

/** A probe that stands for a property the record does not have. */
const ABSENT = Symbol("absent");

const SCALARS: readonly (readonly [string, unknown])[] = [
  ["absent", ABSENT],
  ["undefined", undefined],
  ["null", null],
  ["true", true],
  ["false", false],
  ["zero", 0],
  ["negative zero", -0],
  ["one", 1],
  ["one point zero", 1.0],
  ["two", 2],
  ["minus one", -1],
  ["a fraction", 1.5],
  ["a small fraction", 1e-7],
  ["the largest safe integer", Number.MAX_SAFE_INTEGER],
  ["two to the 53", 2 ** 53],
  ["a huge integer", 1e300],
  ["not a number", Number.NaN],
  ["infinity", Number.POSITIVE_INFINITY],
  ["minus infinity", Number.NEGATIVE_INFINITY],
];

const STRINGS: readonly (readonly [string, unknown])[] = [
  ["an empty string", ""],
  ["a string", "text"],
  ["a string of one", "1"],
  ["a string with a lone surrogate", "a\ud800b"],
  ["a lone low surrogate", "\udc00"],
  ["an astral string", "\u{1f600}"],
  ["a string with a control character", "a\u0000b"],
  ["a hash", HASH],
  ["an uppercase hash", HASH.toUpperCase()],
  ["a short hash", HASH.slice(1)],
  ["a long hash", `${HASH}a`],
  ["a hash and a newline", `${HASH}\n`],
  ["a hash with one other letter", `g${HASH.slice(1)}`],
  ["a hash with a lone surrogate", `\ud800${HASH.slice(1)}`],
  ["a uuid", UUID],
  ["an uppercase uuid", UUID.toUpperCase()],
  ["a mixed case uuid", "123E4567-e89b-42D3-A456-426614174000"],
  ["a version 1 uuid", "123e4567-e89b-12d3-a456-426614174000"],
  ["a uuid of another variant", "123e4567-e89b-42d3-c456-426614174000"],
  ["a uuid with an uppercase variant", "123e4567-e89b-42d3-B456-426614174000"],
  ["a uuid and a newline", `${UUID}\n`],
  ["a uuid without hyphens", UUID.replaceAll("-", "")],
  ["a uuid with a Kelvin sign", `\u212a${UUID.slice(1)}`],
  ["a uuid with a fullwidth digit", `\uff11${UUID.slice(1)}`],
  ["a uuid with a dotted capital I", `\u0130${UUID.slice(1)}`],
  ["a timestamp", "2026-04-07T12:00:00.000Z"],
];

const CONTAINERS: readonly (readonly [string, unknown])[] = [
  ["an empty array", []],
  ["an array of strings", ["b", "a"]],
  ["an array with an empty string", ["a", ""]],
  ["an array with a number", ["a", 1]],
  ["an array with undefined", ["a", undefined]],
  ["an array with a lone surrogate", ["a", "\ud800"]],
  ["an array of hashes", [HASH, "cd".repeat(32)]],
  ["an array with one bad hash", [HASH, "nope"]],
  ["an array with a null", [HASH, null]],
  ["an empty object", {}],
  ["an object", { field: "value" }],
  ["an object without a prototype", Object.create(null)],
  ["a class instance", new Instance()],
  ["a date", new Date(0)],
  ["a map", new Map()],
  ["a function", () => "value"],
  ["a symbol", Symbol("value")],
  ["a big integer", 1n],
];

/** Every probe, by name. */
export const PROBES: readonly (readonly [string, unknown])[] = [
  ...SCALARS,
  ...STRINGS,
  ...CONTAINERS,
];

/** Timestamps at the edges of the calendar, the clock, and the layout. */
export const TIMESTAMPS: readonly string[] = [
  "1970-01-01T00:00:00.000Z",
  "1969-12-31T23:59:59.999Z",
  "9999-12-31T23:59:59.999Z",
  "0999-01-01T00:00:00.000Z",
  "+010000-01-01T00:00:00.000Z",
  "2026-04-07T12:00:00.000Z",
  "2026-04-07T12:00:00.000z",
  "2026-04-07t12:00:00.000Z",
  "2026-04-07 12:00:00.000Z",
  "2026-04-07T12:00:00.00Z",
  "2026-04-07T12:00:00.0000Z",
  "2026-04-07T12:00:00Z",
  "2026-04-07T12:00:00.000+00:00",
  "2026-04-07T12:00:00.000",
  "2026-00-07T12:00:00.000Z",
  "2026-13-07T12:00:00.000Z",
  "2026-04-00T12:00:00.000Z",
  "2026-04-30T12:00:00.000Z",
  "2026-04-31T12:00:00.000Z",
  "2026-01-31T12:00:00.000Z",
  "2026-01-32T12:00:00.000Z",
  "2026-02-28T12:00:00.000Z",
  "2026-02-29T12:00:00.000Z",
  "2024-02-29T12:00:00.000Z",
  "2024-02-30T12:00:00.000Z",
  "2000-02-29T12:00:00.000Z",
  "2100-02-29T12:00:00.000Z",
  "2400-02-29T12:00:00.000Z",
  "2026-04-07T23:59:59.999Z",
  "2026-04-07T24:00:00.000Z",
  "2026-04-07T12:60:00.000Z",
  "2026-04-07T12:00:60.000Z",
  "2026-04-07T12:00:59.999Z",
  "2026-04-07T1a:00:00.000Z",
  "2026-04-07T12:00:00.000Z\n",
  " 2026-04-07T12:00:00.000Z",
  "\uff12026-04-07T12:00:00.000Z",
  "",
];

/** A record whose `key` is `probe`, or that has no `key`. */
export function recordWith(
  probe: unknown,
  key = "field",
): Record<string, unknown> {
  return probe === ABSENT ? {} : { [key]: probe };
}

/** One case of `op` per probe, reading `field` of a record named `thing`. */
export function recordReaderCases(op: string): KeyingVectorCase[] {
  return PROBES.map(([name, probe]) => ({
    name: `${op} of ${name}`,
    op,
    args: { record: recordWith(probe), key: "field", label: "thing" },
  }));
}

/** One case of `op` per probe, with the probe as the value named `thing`. */
export function valueReaderCases(op: string): KeyingVectorCase[] {
  return PROBES.filter(([, probe]) => probe !== ABSENT).map(
    ([name, probe]) => ({
      name: `${op} of ${name}`,
      op,
      args: { value: probe, label: "thing" },
    }),
  );
}

const FIELD_PROBE_NAMES = new Set([
  "absent",
  "undefined",
  "null",
  "true",
  "zero",
  "negative zero",
  "one",
  "two",
  "a fraction",
  "a huge integer",
  "not a number",
  "an empty string",
  "a string",
  "a string with a lone surrogate",
  "a hash",
  "an uppercase hash",
  "a uuid",
  "an uppercase uuid",
  "a version 1 uuid",
  "an empty array",
  "an array with undefined",
  "an object",
  "a map",
]);

/** The probes that tell one kind of field from another. */
const FIELD_PROBES = PROBES.filter(([name]) => FIELD_PROBE_NAMES.has(name));

/**
 * One case of `op` per field of `valid` and field probe: `valid` with that
 * field replaced by the probe, or left out, passed as the argument `argument`.
 */
export function fieldProbeCases(
  op: string,
  argument: string,
  valid: Record<string, unknown>,
): KeyingVectorCase[] {
  return Object.keys(valid).flatMap((field) =>
    FIELD_PROBES.map(([name, probe]) => {
      const { [field]: _, ...rest } = valid;
      return {
        name: `${op} with ${field} ${name}`,
        op,
        args: {
          [argument]: probe === ABSENT ? rest : { ...valid, [field]: probe },
        },
      };
    }),
  );
}

/** A case of `op` for each named value, which `args` makes arguments of. */
export function namedCases<TValue>(
  op: string,
  values: readonly (readonly [name: string, value: TValue])[],
  args: (value: TValue) => Record<string, unknown>,
): KeyingVectorCase[] {
  return values.map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: args(value),
  }));
}
