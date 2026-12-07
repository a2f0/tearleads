import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { KeyingVerificationCode as CoreCode } from "@tearleads/core";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
  normalizeCanonicalJsonValue,
  serializeKeyingCanonicalJson,
} from "./canonical";
import { canonicalClient } from "./canonicalClient";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import type { KeyingHashDomain } from "./keyingHashDomains";
import { legacySerializeCanonicalJson } from "./legacyCanonical.testFixtures";
import { KeyingVerificationError } from "./verificationError";

const MAX_DEPTH = 128;

afterEach(() => {
  mock.restore();
});

// These tests hand the guard what it is there to refuse.
function serialize(value: unknown): string {
  return serializeKeyingCanonicalJson(value as KeyingCanonicalJson);
}

function refusalOf(operation: () => unknown): KeyingVerificationError {
  try {
    operation();
  } catch (error) {
    if (error instanceof KeyingVerificationError) return error;
    throw error;
  }
  throw new Error("expected a keying verification refusal");
}

function expectInvalidShape(operation: () => unknown, message: string): void {
  const refusal = refusalOf(operation);
  expect(refusal.code).toBe("invalid_shape");
  expect(refusal.message).toBe(message);
}

function nestedArrays(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

function nestedObjects(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) value = { a: value };
  return value;
}

/** What the core answers when handed `json` with no guard in front of it. */
function coreRefusal(json: string): string {
  const { outcome } = canonicalClient.canonicalizeJson({ json });
  if (outcome.case !== "refusal") {
    throw new Error(`expected the core to refuse ${json.slice(0, 40)}`);
  }
  return outcome.value.message;
}

describe("what only a JavaScript value can be", () => {
  test("an array hole is refused, not written as null", () => {
    const sparse: unknown[] = [1];
    sparse[2] = 3;
    expectInvalidShape(
      () => serialize(sparse),
      "payload[1] must be canonical JSON",
    );
    expectInvalidShape(
      () => serialize({ list: [sparse] }),
      "payload.list[0][1] must be canonical JSON",
    );
    expectInvalidShape(
      () => normalizeCanonicalJsonValue(sparse, "body"),
      "body[1] must be canonical JSON",
    );
    // JSON.stringify alone would have written the hole as null.
    expect(JSON.stringify(sparse)).toBe("[1,null,3]");
  });

  test("a value that contains itself is refused at the depth limit", async () => {
    const cyclicObject: { self?: unknown } = {};
    cyclicObject.self = cyclicObject;
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    const tooDeep = "nests more than 128 levels deep";
    for (const value of [cyclicObject, cyclicArray, { list: [cyclicObject] }]) {
      expect(refusalOf(() => serialize(value)).message).toEndWith(tooDeep);
      expect(
        refusalOf(() => normalizeCanonicalJsonValue(value, "body")).message,
      ).toEndWith(tooDeep);
      expect(
        refusalOf(() =>
          encodeDomainPayload(
            "tearleads.keying.access-event",
            value as KeyingCanonicalJson,
          ),
        ).code,
      ).toBe("invalid_shape");
      await expect(
        computeKeyingDomainHash(
          "tearleads.keying.access-event",
          value as KeyingCanonicalJson,
        ),
      ).rejects.toBeInstanceOf(KeyingVerificationError);
    }
  });

  test("nesting is accepted to the limit and refused one level past it", () => {
    for (const nest of [nestedArrays, nestedObjects]) {
      const atLimit = nest(MAX_DEPTH);
      expect(serialize(atLimit)).toBe(legacySerializeCanonicalJson(atLimit));
      expect(
        encodeDomainPayload(
          "tearleads.keying.access-event",
          atLimit as KeyingCanonicalJson,
        ).byteLength,
      ).toBeGreaterThan(MAX_DEPTH);
      const refusal = refusalOf(() => serialize(nest(MAX_DEPTH + 1)));
      expect(refusal.code).toBe("invalid_shape");
      expect(refusal.message).toEndWith("nests more than 128 levels deep");
    }
    expectInvalidShape(
      () => serialize([[nestedArrays(MAX_DEPTH - 1)]]),
      `payload${"[0]".repeat(MAX_DEPTH)} nests more than 128 levels deep`,
    );
  });

  test("the guard and the core agree on the depth limit", () => {
    const text = (depth: number) => JSON.stringify(nestedArrays(depth));
    expect(
      canonicalClient.canonicalizeJson({ json: text(MAX_DEPTH) }).outcome.case,
    ).toBe("canonicalJson");
    expect(coreRefusal(text(MAX_DEPTH + 1))).toBe(
      "canonical JSON nests more than 128 levels deep",
    );
    // Far past the limit the core refuses instead of overflowing its stack.
    expect(coreRefusal("[".repeat(500_000))).toBe(
      "canonical JSON nests more than 128 levels deep",
    );
  });

  test("each property is read once, and the text is of the value checked", () => {
    let reads = 0;
    const volatile = {
      get value() {
        reads += 1;
        // Canonical the first time it is read, and not after.
        return reads === 1 ? 1 : Number.NaN;
      },
    };
    expect(serialize(volatile)).toBe('{"value":1}');
    expect(reads).toBe(1);
  });

  test("a toJSON method never stands in for the value", () => {
    const withMethod = { a: 1, toJSON: () => "replaced" };
    expectInvalidShape(
      () => serialize(withMethod),
      "payload.toJSON must be canonical JSON",
    );
    // A toJSON the guard does not see is not copied, so it is never called.
    const hidden = { a: 1 };
    Object.defineProperty(hidden, "toJSON", { value: () => "replaced" });
    expect(serialize(hidden)).toBe('{"a":1}');
    const list: unknown[] = [1, 2];
    Object.defineProperty(list, "toJSON", { value: () => "replaced" });
    expect(serialize(list)).toBe("[1,2]");
    expect(serialize({ toJSON: "a string is only a property" })).toBe(
      '{"toJSON":"a string is only a property"}',
    );
    expectInvalidShape(
      () => serialize({ when: new Date(0) }),
      "payload.when must be canonical JSON",
    );
  });

  test("an undefined payload is refused as the frame's missing property", () => {
    expectInvalidShape(
      () =>
        encodeDomainPayload(
          "tearleads.keying.access-event",
          undefined as unknown as KeyingCanonicalJson,
        ),
      "payload.payload is undefined",
    );
  });
});

describe("what the core decides about a JSON text", () => {
  test("a repeated key is refused", () => {
    expect(coreRefusal('{"a":1,"a":2}')).toBe(
      "canonical JSON repeats a property name",
    );
    expect(coreRefusal('{"a":1,"\\u0061":2}')).toBe(
      "canonical JSON repeats a property name",
    );
  });

  test("input after the value is refused", () => {
    expect(coreRefusal("{} {}")).toBe(
      "canonical JSON has trailing input at byte 3",
    );
    expect(coreRefusal("1,")).toBe(
      "canonical JSON has trailing input at byte 1",
    );
  });

  test("a __proto__ key is an ordinary key", () => {
    const json = '{"b":1,"__proto__":{"a":2},"a":3}';
    expect(canonicalClient.canonicalizeJson({ json }).outcome).toEqual({
      case: "canonicalJson",
      value: '{"__proto__":{"a":2},"a":3,"b":1}',
    });
    expect(serialize(JSON.parse(json))).toBe(
      '{"__proto__":{"a":2},"a":3,"b":1}',
    );
  });

  test("negative zero, a lone surrogate, and a number too large are refused", () => {
    expect(coreRefusal("[-0]")).toBe("canonical JSON contains negative zero");
    expect(coreRefusal('"\\ud800"')).toBe(
      "canonical JSON must be well-formed Unicode",
    );
    expect(coreRefusal("1e999")).toBe(
      "canonical JSON contains a non-finite number",
    );
  });

  test("text that is not JSON is refused", () => {
    for (const json of ["", "{", "[1,]", "{a:1}", "undefined", "NaN", "'a'"]) {
      expect(coreRefusal(json)).toStartWith(
        "canonical JSON is malformed at byte ",
      );
    }
  });
});

describe("a refusal from the core", () => {
  // The adapter's types keep an unlisted domain out; a caller that defeats
  // them is refused by the core.
  const unlisted = "tearleads.keying.made-up" as KeyingHashDomain;

  test("an unlisted domain is refused as invalid_domain", async () => {
    const refusal = refusalOf(() => encodeDomainPayload(unlisted, {}));
    expect(refusal.code).toBe("invalid_domain");
    expect(refusal.message).toBe(
      "keying hash domain is not one the core lists",
    );
    const rejection = computeKeyingDomainHash(unlisted, {});
    await expect(rejection).rejects.toBeInstanceOf(KeyingVerificationError);
    await expect(rejection).rejects.toMatchObject({ code: "invalid_domain" });
  });

  test("is thrown by every adapter, never returned as a result", async () => {
    // What the core would answer if the guard let something through.
    const refused = canonicalClient.canonicalizeJson({ json: "[-0]" });
    const frameRefused = canonicalClient.keyingDomainFrame({
      domain: "tearleads.keying.access-event",
      json: "[-0]",
    });
    const hashRefused = canonicalClient.keyingDomainHash({
      domain: "tearleads.keying.access-event",
      json: "[-0]",
    });
    expect(refused.outcome.case).toBe("refusal");
    if (refused.outcome.case !== "refusal") return;
    expect(refused.outcome.value.code).toBe(CoreCode.INVALID_SHAPE);
    spyOn(canonicalClient, "canonicalizeJson").mockReturnValue(refused);
    spyOn(canonicalClient, "keyingDomainFrame").mockReturnValue(frameRefused);
    spyOn(canonicalClient, "keyingDomainHash").mockReturnValue(hashRefused);

    const message = "canonical JSON contains negative zero";
    expectInvalidShape(() => serialize([0]), message);
    expectInvalidShape(
      () => encodeDomainPayload("tearleads.keying.access-event", [0]),
      message,
    );
    await expect(
      computeKeyingDomainHash("tearleads.keying.access-event", [0]),
    ).rejects.toMatchObject({ code: "invalid_shape", message });
  });

  test("an answer with neither a result nor a refusal is a fault", async () => {
    const empty = { case: undefined, value: undefined } as const;
    const answered = canonicalClient.canonicalizeJson({ json: "1" });
    const framed = canonicalClient.keyingDomainFrame({
      domain: "tearleads.keying.access-event",
      json: "1",
    });
    const hashed = canonicalClient.keyingDomainHash({
      domain: "tearleads.keying.access-event",
      json: "1",
    });
    spyOn(canonicalClient, "canonicalizeJson").mockReturnValue({
      ...answered,
      outcome: empty,
    });
    spyOn(canonicalClient, "keyingDomainFrame").mockReturnValue({
      ...framed,
      outcome: empty,
    });
    spyOn(canonicalClient, "keyingDomainHash").mockReturnValue({
      ...hashed,
      outcome: empty,
    });
    const fault = "neither a result nor a keying refusal";
    expect(() => serialize(1)).toThrow(fault);
    expect(() =>
      encodeDomainPayload("tearleads.keying.access-event", 1),
    ).toThrow(fault);
    await expect(
      computeKeyingDomainHash("tearleads.keying.access-event", 1),
    ).rejects.toThrow(fault);
    expect(() => serialize(1)).not.toThrow(KeyingVerificationError);
  });
});
