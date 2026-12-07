import { test } from "bun:test";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
  normalizeCanonicalJsonValue,
} from "./canonical";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import type { KeyingHashDomain } from "./keyingHashDomains";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  type KeyingVectorOperations,
} from "./keyingVectors.testFixtures";

/*
 * What `@tearleads/core` builds a keying verifier's hashes from, recorded
 * from the TypeScript it mirrors: the canonical serializer's guard
 * (`keying/artifact/draft.rs`).
 */

const RECORDED_FROM = "Recorded from packages/crypto/src under Bun 1.4.3.";

/** `depth` arrays, one inside the other. */
function nested(depth: number): unknown {
  let value: unknown = "leaf";
  for (let level = 0; level < depth; level += 1) {
    value = [value];
  }
  return value;
}

/** Values for the serializer's guard: what it copies and what it refuses. */
const GUARDED: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["a string", "text"],
  ["a string to escape", 'quote " slash \\ tab \t null \u0000 line \u2028'],
  ["an astral string", "\u{1f600}"],
  ["numbers", [0, 1, -1, 1.5, 1e21, 1e-7, 123456789012345680000, 2 ** 53]],
  ["an object out of order", { b: 1, a: { d: [], c: {} } }],
  ["astral and private use keys", { "\ue000": 1, "\u{1f600}": 2, z: 3 }],
  ["a __proto__ key", JSON.parse('{"__proto__": {"a": 1}}')],
  ["undefined", undefined],
  ["a symbol", Symbol("value")],
  ["a date", new Date(0)],
  ["negative zero", -0],
  ["not a number", Number.NaN],
  ["a lone surrogate", "\ud800"],
  ["an undefined property", { a: 1, b: undefined }],
  ["an undefined item", ["a", undefined]],
  ["a hole", new Array(2).fill("a", 1)],
  ["a nested lone surrogate", { a: [{ b: "ok" }, { b: "\udfff" }] }],
  ["a nested negative zero", { a: { b: [0, -0] } }],
  ["a nested infinity", [[1, Number.POSITIVE_INFINITY]]],
  ["a nested map", { a: { b: new Map() } }],
  ["a property name with a lone surrogate", { a: 1, "b\ud800": 2 }],
  ["two refused properties, later key first", { b: undefined, a: Number.NaN }],
  ["two refused properties, earlier key first", { a: -0, b: "\ud800" }],
  ["a refused name before a refused value", { "a\ud800": 1, b: undefined }],
  ["a refused value before a refused name", { b: undefined, "a\ud800": 1 }],
  ["a symbol key", { a: 1, [Symbol("hidden")]: 2 }],
  [
    "a property that is not enumerable",
    Object.defineProperty({ a: 1 }, "b", { value: undefined }),
  ],
  // A vector is one JSON object a line, itself read as canonical JSON, so it
  // has no room for a value at the depth limit. Those are tested where the
  // guard is: `keying/tests/artifacts.rs` and artifactJson.test.ts.
  ["arrays nested 100 deep", nested(100)],
];

const DOMAINS: readonly KeyingHashDomain[] = [
  "tearleads.keying.access-event",
  "tearleads.keying.write-header-signing",
  "tearleads.document.content-record-metadata",
];

const guardCases: KeyingVectorCase[] = [
  ...GUARDED.flatMap(([name, value]) => [
    { name: `copy of ${name}`, op: "copy", args: { value } },
    {
      name: `normalizeCanonicalJsonValue of ${name}`,
      op: "normalizeCanonicalJsonValue",
      args: { value, label: "thing" },
    },
    {
      name: `domainHash of ${name}`,
      op: "domainHash",
      args: { domain: DOMAINS[0], payload: value },
    },
  ]),
  ...GUARDED.flatMap(([name, value]) => [
    {
      name: `rebuild around ${name}`,
      op: "rebuild",
      args: { first: value, second: "second" },
    },
    {
      name: `rebuild behind ${name}`,
      op: "rebuild",
      args: { first: "first", second: value },
    },
  ]),
  ...DOMAINS.flatMap((domain) => [
    {
      name: `domainHash under ${domain}`,
      op: "domainHash",
      args: { domain, payload: { b: [1, "two"], a: null } },
    },
    {
      name: `domainFrame under ${domain}`,
      op: "domainFrame",
      args: { domain, payload: { b: [1, "two"], a: null } },
    },
  ]),
  {
    name: "rebuild of two refused values",
    op: "rebuild",
    args: { first: Number.NaN, second: undefined },
  },
];

interface DomainArgs {
  readonly domain: KeyingHashDomain;
  readonly payload: KeyingCanonicalJson;
}

const guardOperations: KeyingVectorOperations = {
  copy: (args: { value: unknown }) => args.value,
  normalizeCanonicalJsonValue: (args: { value: unknown; label: string }) =>
    normalizeCanonicalJsonValue(args.value, args.label),
  domainHash: (args: DomainArgs) =>
    computeKeyingDomainHash(args.domain, args.payload),
  domainFrame: (args: DomainArgs) =>
    new TextDecoder().decode(encodeDomainPayload(args.domain, args.payload)),
  // The object a verifier builds from what it read: `second` is written
  // first, so the guard meets it first.
  rebuild: (args: { first: unknown; second: unknown }) => ({
    second: args.second,
    first: args.first,
    list: [args.first],
  }),
};

test("the serializer's guard answers as its recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/guard.jsonl",
    [
      "The canonical serializer's guard, and domain frames and hashes.",
      RECORDED_FROM,
    ],
    guardCases,
    guardOperations,
  );
});
