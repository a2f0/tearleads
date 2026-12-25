import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import * as fc from "fast-check";
import { sha256Hex } from "../../primitives/seedDerivation";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
  serializeKeyingCanonicalJson,
} from "./canonical";
import { canonicalClient } from "./canonicalClient";
import {
  canonicalJson,
  canonicalNumber,
  MAX_NUMBER_TEXT_LENGTH,
} from "./canonicalJson.testFixtures";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import { canonicalJsonPieces, MAX_INLINE_JSON_LENGTH } from "./canonicalPieces";
import {
  legacyDomainFrame,
  legacySerializeCanonicalJson,
} from "./legacyCanonical.testFixtures";

/*
 * `@tearleads/core` never gives back the memory a request grew it to, so a
 * value whose JSON text is long must not be handed to it whole. It is written
 * as its parts, and the core is handed only parts within the limit. The bytes
 * are the same as for any other value: these tests hold them to the
 * TypeScript serializer the core replaced.
 */

const DOMAIN = "tearleads.keying.access-event";
const utf8 = new TextDecoder();
/** Characters JSON escapes, and ones whose UTF-16 and UTF-8 forms differ. */
const AWKWARD = ['"', "\\", "/", "\n", "\u0000", "\u007f", "ä", " "];

afterEach(() => {
  mock.restore();
});

function serialize(value: unknown): string {
  return serializeKeyingCanonicalJson(value as KeyingCanonicalJson);
}

/** A string of `length` code units that ends with every awkward character. */
function longText(length: number, fill = "a"): string {
  const tail = `${AWKWARD.join("")}\u{1f600}`;
  return fill.repeat(Math.max(0, length - tail.length)) + tail;
}

async function expectLegacyBytes(value: unknown): Promise<void> {
  const payload = value as KeyingCanonicalJson;
  const frame = legacyDomainFrame(DOMAIN, value);
  expect(serialize(value)).toBe(legacySerializeCanonicalJson(value));
  expect(utf8.decode(encodeDomainPayload(DOMAIN, payload))).toBe(frame);
  expect(await computeKeyingDomainHash(DOMAIN, payload)).toBe(sha256Hex(frame));
}

/** The size of the largest request handed to the core while `run` runs. */
async function largestRequest(run: () => unknown): Promise<number> {
  const dispatch = defaultCoreTransport.dispatch;
  let largest = 0;
  const spy = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
    (request) => {
      largest = Math.max(largest, request.byteLength);
      return dispatch(request);
    },
  );
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return largest;
}

/** What the core answers for `json`, and each text it was handed. */
function countingCore() {
  const handed: string[] = [];
  const canonicalize = (json: string) => {
    handed.push(json);
    const { outcome } = canonicalClient.canonicalizeJson({ json });
    if (outcome.case !== "canonicalJson") throw new Error("refused");
    return outcome.value;
  };
  return { canonicalize, handed };
}

/**
 * Holds the pieces `value` is written in at `limit` to the bytes of the
 * TypeScript serializer and of `JSON.stringify` (which agree for a value
 * whose keys are in canonical order or which has none), and holds each text
 * handed to the core to the limit. A number or a literal is handed over
 * alone whatever the limit, and nothing else is: it is never split, so a
 * limit under its length cannot be met, and its length has a bound of its own.
 */
function expectSameBytesInPieces(value: unknown, limit: number): void {
  const { canonicalize, handed } = countingCore();
  const guarded = JSON.parse(JSON.stringify(value));
  const pieces = canonicalJsonPieces(
    guarded,
    JSON.stringify(guarded),
    canonicalize,
    limit,
  );
  expect(pieces.join("")).toBe(legacySerializeCanonicalJson(value));
  for (const json of handed) {
    if (json.length > limit) {
      const scalar: unknown = JSON.parse(json);
      expect(scalar === null || typeof scalar !== "object").toBe(true);
      expect(typeof scalar).not.toBe("string");
      expect(json.length).toBeLessThanOrEqual(MAX_NUMBER_TEXT_LENGTH);
    }
  }
}

describe("a value too long to hand to the core whole", () => {
  test("is written to the same bytes whatever makes it long", async () => {
    const big = longText(MAX_INLINE_JSON_LENGTH + 1);
    const medium = longText(300, "\u00e4");
    const hashes = Array.from({ length: 6400 }, (_, index) =>
      sha256Hex(`citation-${index}`),
    );
    for (const value of [
      big,
      // Surrogate pairs at even and at odd offsets, so that whichever way a
      // hash is fed in slices, a slice would end inside one.
      [
        "\u{1f600}".repeat(MAX_INLINE_JSON_LENGTH),
        `a${"\u{1f600}".repeat(MAX_INLINE_JSON_LENGTH)}`,
      ],
      [big],
      { z: big, a: 1, "\u{1f600}": medium, "\ue000": [medium, big, null] },
      { nested: { deeper: [{ text: big }, { text: medium }] }, n: 1.5e21 },
      // A key too long to hand over, and the same long string twice.
      { first: big, second: big, [longText(MAX_INLINE_JSON_LENGTH, "k")]: 1 },
      // Long with no long string in it: a write header's citations, numbers,
      // and an object of many keys whose UTF-16 and UTF-8 order differ.
      { version: 1, citations: hashes, signedAt: "2026-01-01T00:00:00.000Z" },
      Array.from({ length: 30000 }, (_, index) => index / 7),
      Object.fromEntries(
        hashes.flatMap((hash, index) => [
          [`${hash}\u{1f600}`, index],
          [`${hash}\ue000`, [index, null]],
          [`\uffff${index}`, { hash }],
        ]),
      ),
    ]) {
      expect(JSON.stringify(value).length).toBeGreaterThan(
        MAX_INLINE_JSON_LENGTH,
      );
      await expectLegacyBytes(value);
    }
  });

  test("is written to the same bytes at any limit", async () => {
    // A small limit splits ordinary values everywhere a long one can split.
    await fc.assert(
      fc.property(
        canonicalJson,
        fc.integer({ min: 2, max: 200 }),
        (value, limit) => {
          expectSameBytesInPieces(value, limit);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("a number is the same bytes wherever a part ends", () => {
    // The longest spellings there are, and ones on each side of where the
    // spelling turns to an exponent, at every limit around their lengths.
    const numbers = [
      -0.0000010032779246583351, 0.0000010032779246583351,
      -0.000009999999999999999, -1.0032779246583351e-6, -1.0032779246583351e-7,
      -9.999999999999997e-7, 1e-7, -1e-7, -1e-6, 1e21, -1e21,
      -999999999999999900000, -1.0000000000000001e21, -2.2250738585072014e-308,
      -1.7976931348623157e308, -5e-324,
    ];
    expect(JSON.stringify(numbers[0])).toBe("-0.0000010032779246583351");
    expect(JSON.stringify(numbers[0])).toHaveLength(MAX_NUMBER_TEXT_LENGTH);
    for (const [index, number] of numbers.entries()) {
      const other = numbers[(index + 5) % numbers.length] ?? 0;
      for (const value of [
        number,
        [number],
        [number, other],
        [other, number],
        // What fast-check found (seed 228298386): a number of 25 code units
        // alone in a part, where this suite allowed a part 24.
        [{ "": [number] }, 2],
        { a: number, b: [other, number], c: { "": number } },
        [[number], [[other]], number],
      ]) {
        expect(serialize(value)).toBe(JSON.stringify(value));
        for (let limit = 2; limit <= 64; limit += 1) {
          expectSameBytesInPieces(value, limit);
        }
      }
    }
  });

  test("no number is spelled longer than the longest one known", async () => {
    await fc.assert(
      fc.property(canonicalNumber, (number) => {
        const { canonicalize } = countingCore();
        const spelled = JSON.stringify(number);
        expect(spelled.length).toBeLessThanOrEqual(MAX_NUMBER_TEXT_LENGTH);
        expect(canonicalize(spelled)).toBe(spelled);
        expect(canonicalize(`[${spelled}]`)).toBe(`[${spelled}]`);
      }),
      { numRuns: 2000 },
    );
  });

  test("changes nothing at the limit, on either side of it", async () => {
    // JSON text of a string of n plain characters is n + 2 code units.
    for (const length of [-3, -2, -1, 0]) {
      const text = "a".repeat(MAX_INLINE_JSON_LENGTH + length);
      expect(JSON.stringify(text).length).toBe(
        MAX_INLINE_JSON_LENGTH + length + 2,
      );
      await expectLegacyBytes(text);
      await expectLegacyBytes([text, 1]);
    }
  });

  test("never crosses into the core in one piece", async () => {
    const megabytes = 4 * 1024 * 1024;
    const ciphertext = "A".repeat(megabytes);
    const keyring = { version: 1, sealed: ciphertext, iv: "AAAA" };
    const numbers = Array.from({ length: 400000 }, (_, index) => index);
    const entries = Object.fromEntries(
      numbers
        .slice(0, 60000)
        .map((index) => [`key-${index}`, `value-${index}`]),
    );
    // A slice of text to hash, and the envelope around it.
    const hashBound = 256 * 1024 + 1024;
    // A part to canonicalize, which is ASCII here, and the envelope around it.
    const partBound = MAX_INLINE_JSON_LENGTH + 1024;
    for (const value of [ciphertext, keyring, numbers, entries]) {
      const payload = value as KeyingCanonicalJson;
      expect(
        await largestRequest(() => computeKeyingDomainHash(DOMAIN, payload)),
      ).toBeLessThanOrEqual(hashBound);
      expect(
        await largestRequest(() => encodeDomainPayload(DOMAIN, payload)),
      ).toBeLessThanOrEqual(partBound);
      expect(await largestRequest(() => serialize(value))).toBeLessThanOrEqual(
        partBound,
      );
      expect(await computeKeyingDomainHash(DOMAIN, payload)).toBe(
        sha256Hex(legacyDomainFrame(DOMAIN, value)),
      );
    }
  });

  test("a value nested deep in long containers is spelled out once", async () => {
    // 120 containers, each too long to hand over because of what is inside.
    let value: unknown = Array.from({ length: 30000 }, (_, index) => index);
    for (let level = 0; level < 120; level += 1) {
      value = level % 2 === 0 ? [value, "pad"] : { nested: value, pad: 1 };
    }
    const length = JSON.stringify(value).length;
    expect(length).toBeGreaterThan(MAX_INLINE_JSON_LENGTH);
    await expectLegacyBytes(value);

    const stringify = JSON.stringify;
    let spelled = 0;
    JSON.stringify = ((subject: unknown) => {
      const text = stringify(subject);
      spelled += text.length;
      return text;
    }) as typeof JSON.stringify;
    try {
      await computeKeyingDomainHash(DOMAIN, value as KeyingCanonicalJson);
    } finally {
      JSON.stringify = stringify;
    }
    // Once to see that it is long, once to measure, once to hand over; not
    // once for each of the 120 containers around it.
    expect(spelled).toBeLessThan(length * 5);
  });

  test("a value of ordinary size still crosses once, whole", async () => {
    const calls = spyOn(defaultCoreTransport, "dispatch");
    const value = { text: longText(1000), list: [1, 2, 3] };
    await computeKeyingDomainHash(DOMAIN, value);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  test("an unknown frame layout is a fault, not a guess", () => {
    const big = longText(MAX_INLINE_JSON_LENGTH);
    const framed = canonicalClient.keyingDomainFrame({
      domain: DOMAIN,
      json: "null",
    });
    spyOn(canonicalClient, "keyingDomainFrame").mockReturnValue({
      ...framed,
      outcome: {
        case: "frame",
        value: new TextEncoder().encode('{"payload":null,"domain":"x"}'),
      },
    });
    expect(() => encodeDomainPayload(DOMAIN, big)).toThrow(
      "framed a payload in an unknown layout",
    );
  });

  test("a refusal reaches the caller from either path", async () => {
    const big = longText(MAX_INLINE_JSON_LENGTH);
    const refused = { big, bad: [-0] };
    expect(() => serialize(refused)).toThrow(
      "payload.bad[0] contains negative zero",
    );
    const unlisted = "tearleads.keying.made-up" as typeof DOMAIN;
    expect(() => encodeDomainPayload(unlisted, big)).toThrow(
      "keying hash domain is not one the core lists",
    );
    await expect(computeKeyingDomainHash(unlisted, big)).rejects.toMatchObject({
      code: "invalid_domain",
    });
  });
});

test("a digest of the wrong size is a fault, not a hash", async () => {
  const answered = canonicalClient.keyingDomainHash({
    domain: DOMAIN,
    json: "1",
  });
  if (answered.outcome.case !== "digest") throw new Error("expected a digest");
  for (const digest of [
    new Uint8Array(0),
    answered.outcome.value.subarray(1),
  ]) {
    spyOn(canonicalClient, "keyingDomainHash").mockReturnValue({
      ...answered,
      outcome: { case: "digest", value: digest },
    });
    await expect(computeKeyingDomainHash(DOMAIN, 1)).rejects.toThrow(
      "digest of the wrong size",
    );
    mock.restore();
  }
});
