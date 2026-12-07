import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  type CanonicalServiceClient,
  createCanonicalServiceClient,
  KeyingVerificationCode,
} from "./index";

const DOMAIN = "tearleads.keying.access-event-body";

describe("Generated CanonicalServiceClient over Rust WASM", () => {
  let canonical: CanonicalServiceClient;

  beforeAll(async () => {
    canonical = createCanonicalServiceClient(await loadLocalWasmTransport());
  });

  test("canonical JSON sorts keys by code unit and drops whitespace", () => {
    const { outcome } = canonical.canonicalizeJson({
      json: ' { "\uffff" : 1, "\u{1f600}" : [ 1.0, 1e21, 1E-7 ], "a" : "\\u00e4/" } ',
    });
    expect(outcome).toEqual({
      case: "canonicalJson",
      value: '{"a":"\u00e4/","\u{1f600}":[1,1e+21,1e-7],"\uffff":1}',
    });
  });

  test("numbers are spelled as this runtime spells them", () => {
    // A fixed xorshift stream of double bit patterns.
    let state = 0x9e3779b97f4a7c15n;
    const view = new DataView(new ArrayBuffer(8));
    const numbers: number[] = [];
    while (numbers.length < 4000) {
      state ^= (state << 13n) & 0xffffffffffffffffn;
      state ^= state >> 7n;
      state ^= (state << 17n) & 0xffffffffffffffffn;
      view.setBigUint64(0, state);
      const value = view.getFloat64(0);
      if (Number.isFinite(value) && !Object.is(value, -0)) numbers.push(value);
    }
    const json = JSON.stringify(numbers);
    expect(canonical.canonicalizeJson({ json }).outcome).toEqual({
      case: "canonicalJson",
      value: json,
    });
    // The same doubles spelled with more digits than they need.
    const padded = `[${numbers.map((value) => value.toPrecision(17)).join(",")}]`;
    expect(canonical.canonicalizeJson({ json: padded }).outcome).toEqual({
      case: "canonicalJson",
      value: json,
    });
  });

  test("a refusal is an answer with a keying verification code", () => {
    for (const [json, message] of [
      ['{"a":1,"a":2}', "canonical JSON repeats a property name"],
      ["-0", "canonical JSON contains negative zero"],
      ['"\\udc00"', "canonical JSON must be well-formed Unicode"],
      ["[] []", "canonical JSON has trailing input at byte 3"],
    ] as const) {
      const { outcome } = canonical.canonicalizeJson({ json });
      expect(outcome.case).toBe("refusal");
      if (outcome.case !== "refusal") continue;
      expect(outcome.value.code).toBe(KeyingVerificationCode.INVALID_SHAPE);
      expect(outcome.value.message).toBe(message);
    }
    const unlisted = canonical.keyingDomainHash({
      domain: "tearleads.keying.made-up",
      json: "{}",
    }).outcome;
    expect(unlisted.case).toBe("refusal");
    if (unlisted.case !== "refusal") return;
    expect(unlisted.value.code).toBe(KeyingVerificationCode.INVALID_DOMAIN);
  });

  test("a keying domain hash is SHA-256 of the canonical domain frame", () => {
    const json = '{"b":null,"a":[1,2]}';
    const frame = `{"domain":"${DOMAIN}","payload":{"a":[1,2],"b":null}}`;
    const framed = canonical.keyingDomainFrame({ domain: DOMAIN, json });
    expect(framed.outcome.case).toBe("frame");
    if (framed.outcome.case !== "frame") return;
    expect(new TextDecoder().decode(framed.outcome.value)).toBe(frame);

    const hashed = canonical.keyingDomainHash({ domain: DOMAIN, json });
    expect(hashed.outcome.case).toBe("digest");
    if (hashed.outcome.case !== "digest") return;
    expect(Buffer.from(hashed.outcome.value).toString("hex")).toBe(
      createHash("sha256").update(frame).digest("hex"),
    );
  });

  test("the domain list holds each domain once", () => {
    const { domains } = canonical.listKeyingHashDomains();
    expect(domains).toHaveLength(38);
    expect(new Set(domains).size).toBe(domains.length);
    expect(domains).toContain(DOMAIN);
  });

  test("signed names and signer names are judged by the core", () => {
    const check = (name: string, maxLength: number) =>
      canonical.checkSignedName({ name, maxLength, label: "event.name" })
        .refusal?.message;
    expect(check("laptop", 128)).toBeUndefined();
    expect(check("laptop", 5)).toBe("event.name may be at most 5 characters");
    expect(check("lap\u0000top", 128)).toBe(
      "event.name may not hold a control character",
    );

    const deviceId = "11111111-1111-4111-8111-111111111111";
    const stateHash = "a".repeat(64);
    const { name } = canonical.deviceSignerName({ deviceId, stateHash });
    expect(name).toBe(`device:${deviceId}:${stateHash}`);
    expect(canonical.deviceSignerName({ deviceId: "x", stateHash }).name).toBe(
      "",
    );
    const parsed = canonical.parseArtifactSigner({ deviceName: name }).device;
    expect(parsed?.deviceId).toBe(deviceId);
    expect(parsed?.stateHash).toBe(stateHash);
    expect(
      canonical.parseArtifactSigner({ deviceName: `${name}\n` }).device,
    ).toBeUndefined();
    expect(
      canonical.sameArtifactSigner({ left: "root", right: "x" }).same,
    ).toBe(true);
    expect(canonical.sameArtifactSigner({ left: name, right: "x" }).same).toBe(
      false,
    );
  });
});
