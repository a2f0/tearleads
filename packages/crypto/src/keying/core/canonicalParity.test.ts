import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import { sha256Hex } from "../../primitives/seedDerivation";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
  normalizeCanonicalJsonValue,
  serializeKeyingCanonicalJson,
} from "./canonical";
import { canonicalClient } from "./canonicalClient";
import {
  canonicalJson,
  canonicalNumber,
  EDGE_NUMBERS,
  refusedValue,
  replaceAt,
  wellFormedText,
} from "./canonicalJson.testFixtures";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import type { KeyingHashDomain } from "./keyingHashDomains";
import {
  legacyDomainFrame,
  legacyNormalize,
  legacySerializeCanonicalJson,
} from "./legacyCanonical.testFixtures";
import { KeyingVerificationError } from "./verificationError";

/*
 * `@tearleads/core` produces canonical JSON. Every signature and hash made
 * before it did covers the bytes the TypeScript serializer produced, so the
 * core is held to that serializer, kept in legacyCanonical.testFixtures.ts.
 */

const PROPERTY_RUNS = 300;
const utf8 = new TextDecoder();

const domain = fc.constantFrom<KeyingHashDomain>(
  "tearleads.keying.access-event",
  "tearleads.keying.access-event-signing",
  "tearleads.keying.write-header-signing",
  "tearleads.document.content-record-metadata",
);

/** The value an operation returns, or the code and message it refuses with. */
function outcomeOf(operation: () => unknown): unknown {
  try {
    return { value: operation() };
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return { code: error.code, message: error.message };
    }
    throw error;
  }
}

// The fixtures build values the guard is there to judge, so they are unknown.
function serialize(value: unknown): string {
  return serializeKeyingCanonicalJson(value as KeyingCanonicalJson);
}

describe("canonical JSON parity with the TypeScript serializer", () => {
  test("serializes every canonical value to the same text", async () => {
    await fc.assert(
      fc.property(canonicalJson, (value) => {
        const expected = legacySerializeCanonicalJson(value);
        expect(serialize(value)).toBe(expected);
        // Canonical JSON read back and serialized again does not change.
        expect(serialize(JSON.parse(expected))).toBe(expected);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("frames and hashes every canonical value to the same bytes", async () => {
    await fc.assert(
      fc.property(domain, canonicalJson, async (name, value) => {
        const frame = legacyDomainFrame(name, value);
        const payload = value as KeyingCanonicalJson;
        expect(utf8.decode(encodeDomainPayload(name, payload))).toBe(frame);
        expect(await computeKeyingDomainHash(name, payload)).toBe(
          sha256Hex(frame),
        );
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("spells every finite double as Number::toString does", async () => {
    await fc.assert(
      fc.property(
        fc.array(canonicalNumber, { minLength: 1, maxLength: 64 }),
        (numbers) => {
          expect(serialize(numbers)).toBe(`[${numbers.map(String).join(",")}]`);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
    expect(serialize(EDGE_NUMBERS)).toBe(
      legacySerializeCanonicalJson(EDGE_NUMBERS),
    );
  });

  test("reads any spelling of a number as the double JSON.parse reads", async () => {
    const spellings = (value: number): string[] => [
      value.toExponential(),
      value.toPrecision(17),
      value.toExponential(20),
      value.toExponential(20).replace("e", "E"),
    ];
    await fc.assert(
      fc.property(canonicalNumber, (value) => {
        for (const text of spellings(value)) {
          const parsed: unknown = JSON.parse(text);
          if (Object.is(parsed, -0)) continue;
          const { outcome } = canonicalClient.canonicalizeJson({ json: text });
          expect(outcome).toEqual({
            case: "canonicalJson",
            value: String(parsed),
          });
        }
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("normalizes and refuses exactly as the TypeScript guard did", async () => {
    await fc.assert(
      fc.property(
        canonicalJson,
        fc.array(fc.nat(), { maxLength: 4 }),
        fc.option(refusedValue, { nil: null, freq: 2 }),
        (base, steps, refused) => {
          const value =
            refused === null ? base : replaceAt(base, steps, refused);
          expect(
            outcomeOf(() => normalizeCanonicalJsonValue(value, "label")),
          ).toEqual(outcomeOf(() => legacyNormalize(value, "label")));
          // One refused value in a canonical one: the same refusal, word for
          // word, from the serializer too.
          expect(outcomeOf(() => serialize(value))).toEqual(
            outcomeOf(() => legacySerializeCanonicalJson(value)),
          );
          expect(
            outcomeOf(() =>
              utf8.decode(
                encodeDomainPayload(
                  "tearleads.keying.access-event",
                  value as KeyingCanonicalJson,
                ),
              ),
            ),
          ).toEqual(
            outcomeOf(() =>
              legacyDomainFrame("tearleads.keying.access-event", value),
            ),
          );
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("orders keys as compareCanonicalStrings orders them", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(wellFormedText, { minLength: 2, maxLength: 12 }),
        (keys) => {
          const object = Object.fromEntries(keys.map((key) => [key, 0]));
          const sorted = [...keys].sort(compareCanonicalStrings);
          expect(serialize(object)).toBe(
            `{${sorted.map((key) => `${JSON.stringify(key)}:0`).join(",")}}`,
          );
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("keeps the order the TypeScript guard gave a normalized copy", async () => {
    await fc.assert(
      fc.property(canonicalJson, (value) => {
        // JSON.stringify writes keys in the order the copy holds them.
        expect(
          JSON.stringify(normalizeCanonicalJsonValue(value, "label")),
        ).toBe(JSON.stringify(legacyNormalize(value, "label")));
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });
});
