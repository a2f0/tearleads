import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import fc from "fast-check";
import { sha256Hex } from "../../primitives/seedDerivation";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
  serializeKeyingCanonicalJson,
} from "./canonical";
import { canonicalClient } from "./canonicalClient";
import {
  canonicalJsonPieces,
  MAX_INLINE_JSON_LENGTH,
} from "./canonicalHeldStrings";
import { canonicalJson } from "./canonicalJson.testFixtures";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import {
  legacyDomainFrame,
  legacySerializeCanonicalJson,
} from "./legacyCanonical.testFixtures";

/*
 * `@tearleads/core` never gives back the memory a request grew it to, so a
 * value that is megabytes of text must not be handed to it whole. Its long
 * strings are held back and written where the core leaves a mark for them.
 * The bytes are the same as for any other value: these tests hold them to
 * the TypeScript serializer the core replaced.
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

/** Makes the random bits of a mark all zero, so a test can spell the mark. */
function pinRandomBits(): void {
  spyOn(crypto, "getRandomValues").mockImplementation(
    <T extends ArrayBufferView | null>(array: T): T => array,
  );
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

describe("a value too long to hand to the core whole", () => {
  test("is written to the same bytes wherever its long strings are", async () => {
    const big = longText(MAX_INLINE_JSON_LENGTH + 1);
    const medium = longText(300, "ä");
    for (const value of [
      big,
      [big],
      { z: big, a: 1, "\u{1f600}": medium, "": [medium, big, null] },
      { nested: { deeper: [{ text: big }, { text: medium }] }, n: 1.5e21 },
      // The same long string twice, and a long key, which is never held.
      { first: medium, second: medium, [longText(400, "k")]: big },
      // A short string and a key beside the long ones stay where they are.
      { short: "tearleads-held-string-", big, list: ["", "x", medium] },
    ]) {
      await expectLegacyBytes(value);
    }
  });

  test("is written to the same bytes for arbitrary values around it", async () => {
    const big = longText(MAX_INLINE_JSON_LENGTH);
    const longString = fc
      .tuple(
        fc.integer({ min: 200, max: 700 }),
        fc.constantFrom("a", "ä", "中", '"', "\\", "\n", "\u{1f600}"),
      )
      .map(([length, fill]) => longText(length, fill));
    await fc.assert(
      fc.asyncProperty(
        canonicalJson,
        fc.array(longString, { maxLength: 6 }),
        async (body, strings) => {
          await expectLegacyBytes({ body, strings, big });
          await expectLegacyBytes([strings, body, big, ...strings]);
        },
      ),
      { numRuns: 20 },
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
    }
  });

  test("never crosses into the core in one piece", async () => {
    const megabytes = 4 * 1024 * 1024;
    const ciphertext = "A".repeat(megabytes);
    const keyring = { version: 1, sealed: ciphertext, iv: "AAAA" };
    // A slice of text to hash, and the envelope around it.
    const bound = MAX_INLINE_JSON_LENGTH + 1024;
    expect(
      await largestRequest(() => computeKeyingDomainHash(DOMAIN, ciphertext)),
    ).toBeLessThanOrEqual(bound);
    expect(
      await largestRequest(() => computeKeyingDomainHash(DOMAIN, keyring)),
    ).toBeLessThanOrEqual(bound);
    expect(
      await largestRequest(() => encodeDomainPayload(DOMAIN, keyring)),
    ).toBeLessThan(1024);
    expect(await largestRequest(() => serialize(keyring))).toBeLessThan(1024);
    expect(await computeKeyingDomainHash(DOMAIN, keyring)).toBe(
      sha256Hex(legacyDomainFrame(DOMAIN, keyring)),
    );
  });

  test("a value of ordinary size still crosses once, whole", async () => {
    const calls = spyOn(defaultCoreTransport, "dispatch");
    const value = { text: longText(1000), list: [1, 2, 3] };
    await computeKeyingDomainHash(DOMAIN, value);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  test("is refused, not misassembled, when a string imitates a mark", () => {
    // With the random bits pinned, a value can hold the mark it will be given.
    pinRandomBits();
    const mark = `tearleads-held-string-${"0".repeat(32)}-0-`;
    const big = longText(MAX_INLINE_JSON_LENGTH);
    for (const value of [
      { imitation: mark, big },
      { [mark]: 1, big, also: mark },
      [mark, big],
    ]) {
      expect(() => serialize(value)).toThrow(
        "canonical JSON could not be assembled around its strings",
      );
      expect(() =>
        encodeDomainPayload(DOMAIN, value as KeyingCanonicalJson),
      ).toThrow("canonical JSON could not be assembled around its strings");
    }
    // Unpinned, the same values are written like any other.
    mock.restore();
    expect(serialize({ imitation: mark, big })).toBe(
      legacySerializeCanonicalJson({ imitation: mark, big }),
    );
  });

  test("is assembled only when every mark comes back exactly once", () => {
    pinRandomBits();
    const mark = (index: number) =>
      `"tearleads-held-string-${"0".repeat(32)}-${index}-"`;
    const value = [longText(300, "a"), longText(300, "b")];
    const assemble = (laidOut: string) =>
      canonicalJsonPieces(value, () => laidOut).join("");
    expect(assemble(`[${mark(0)},${mark(1)}]`)).toBe(JSON.stringify(value));
    // The order is the core's to choose.
    expect(assemble(`[${mark(1)},${mark(0)}]`)).toBe(
      JSON.stringify([value[1], value[0]]),
    );
    for (const laidOut of [
      `[${mark(0)}]`,
      `[${mark(0)},${mark(0)}]`,
      `[${mark(0)},${mark(1)},${mark(1)}]`,
      `[${mark(0)},${mark(2)}]`,
      "[]",
    ]) {
      expect(() => assemble(laidOut)).toThrow(
        "canonical JSON could not be assembled around its strings",
      );
    }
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
