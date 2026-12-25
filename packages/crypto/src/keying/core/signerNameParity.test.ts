import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { KeyingVerificationCode as CoreCode } from "@tearleads/core";
import {
  MAX_ACCESS_EVENT_NAME_LENGTH,
  MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH,
} from "@tearleads/validators/util";
import * as fc from "fast-check";
import {
  deviceSignerName,
  parseArtifactSigner,
  sameArtifactSignerDevice,
} from "./artifactSigner";
import { canonicalClient } from "./canonicalClient";
import { anyText, wellFormedText } from "./canonicalJson.testFixtures";
import {
  legacyCheckSignedName,
  legacyDeviceSignerName,
  legacyParseArtifactSigner,
  legacySameArtifactSignerDevice,
} from "./legacyCanonical.testFixtures";
import {
  readAccessEventName,
  readBundleSignerDeviceId,
  readWriterDeviceId,
} from "./signedName.testFixtures";
import { KeyingVerificationError } from "./verificationError";

/*
 * `@tearleads/core` decides what a signed name may be and which key a signed
 * device name designates. It is held to the TypeScript it replaced, kept in
 * legacyCanonical.testFixtures.ts.
 */

const PROPERTY_RUNS = 300;

afterEach(() => {
  mock.restore();
});

function outcomeOf(operation: () => unknown): unknown {
  try {
    return { value: operation() };
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return { code: error.code, message: error.message };
    }
    return { thrown: error instanceof Error ? error.message : String(error) };
  }
}

const hex = (length: number) =>
  fc
    .array(fc.constantFrom(..."0123456789abcdef"), {
      minLength: length,
      maxLength: length,
    })
    .map((digits) => digits.join(""));

const deviceId = fc
  .tuple(hex(8), hex(4), hex(4), hex(4), hex(12))
  .map((parts) => parts.join("-"));

const deviceName = fc
  .tuple(deviceId, hex(64))
  .map(([id, stateHash]) => `device:${id}:${stateHash}`);

/** A device signer name with one edit, which is almost never still one. */
const editedDeviceName = fc
  .tuple(
    deviceName,
    fc.nat(),
    fc.constantFrom("replace", "insert", "delete", "append"),
    fc.constantFrom(
      ..."0af9AFg:- _\n\u0000",
      "ä",
      "１",
      "\u{1f600}",
      "\ud800",
      "device:",
    ),
  )
  .map(([name, position, edit, text]) => {
    const index = position % name.length;
    if (edit === "append") return name + text;
    const end = edit === "insert" ? index : index + 1;
    return (
      name.slice(0, index) + (edit === "delete" ? "" : text) + name.slice(end)
    );
  });

const signerName = fc.oneof(
  deviceName,
  editedDeviceName,
  anyText,
  fc.constantFrom("root", "", "laptop", `signing-key:${"b".repeat(64)}`),
);

/** A name near a length limit, in characters of one, two, and three bytes. */
const boundedName = fc
  .tuple(
    fc.constantFrom("a", "ä", "中", "\u{1f600}", "\n", "\u007f", "\ud800"),
    fc.integer({ min: 0, max: 140 }),
    anyText,
  )
  .map(([unit, count, tail]) => unit.repeat(count) + tail);

/** What the TypeScript reader made of a value read from a record. */
function legacyRead(value: unknown, maxLength: number, label: string): unknown {
  return outcomeOf(() => {
    if (typeof value !== "string") {
      legacyCheckSignedName("", maxLength, label);
      return value;
    }
    legacyCheckSignedName(value, maxLength, label);
    return value;
  });
}

describe("signed name parity with the TypeScript reader", () => {
  test("the core judges a well-formed name as the reader did", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          wellFormedText,
          boundedName.filter((name) => name.isWellFormed()),
        ),
        fc.integer({ min: 0, max: 140 }),
        (name, maxLength) => {
          const { outcome } = canonicalClient.checkSignedName({
            name,
            maxLength,
            label: "record.name",
          });
          const judged: unknown =
            outcome.case === "refusal"
              ? {
                  code: (CoreCode[outcome.value.code] ?? "").toLowerCase(),
                  message: outcome.value.message,
                }
              : {
                  value: outcome.case === "accepted" ? undefined : "no answer",
                };
          expect(judged).toEqual(
            outcomeOf(() =>
              legacyCheckSignedName(name, maxLength, "record.name"),
            ),
          );
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("each reader accepts and refuses the names it did", async () => {
    const readers = [
      {
        read: (name: unknown) => readWriterDeviceId({ writerDeviceId: name }),
        label: "write header.writerDeviceId",
        maxLength: MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH,
      },
      {
        read: (name: unknown) =>
          readAccessEventName({ eventId: name }, "eventId"),
        label: "access event.eventId",
        maxLength: MAX_ACCESS_EVENT_NAME_LENGTH,
      },
      {
        read: (name: unknown) =>
          readAccessEventName({ signerDeviceId: name }, "signerDeviceId"),
        label: "access event.signerDeviceId",
        maxLength: MAX_ACCESS_EVENT_NAME_LENGTH,
      },
      {
        read: (name: unknown) =>
          readBundleSignerDeviceId({ signerDeviceId: name }),
        label: "document content-key bundle.signerDeviceId",
        maxLength: MAX_ACCESS_EVENT_NAME_LENGTH,
      },
    ];
    await fc.assert(
      fc.property(
        fc.constantFrom(...readers),
        fc.oneof(
          boundedName,
          anyText,
          signerName,
          fc.constantFrom<unknown>(undefined, null, 7, ["name"], { name: 1 }),
        ),
        ({ read, label, maxLength }, name) => {
          const actual = outcomeOf(() => read(name));
          const expected = legacyRead(name, maxLength, label);
          expect(actual).toEqual(expected);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("a name is measured in UTF-16 code units", () => {
    const max = MAX_ACCESS_EVENT_NAME_LENGTH;
    const read = (name: string) =>
      readAccessEventName({ eventId: name }, "eventId");
    expect(read("\u4e2d".repeat(max))).toHaveLength(max);
    expect(read("\u{1f600}".repeat(max / 2))).toHaveLength(max);
    expect(outcomeOf(() => read(`a${"\u{1f600}".repeat(max / 2)}`))).toEqual({
      code: "invalid_shape",
      message: `access event.eventId may be at most ${max} characters`,
    });
    for (const control of ["\u0000", "\n", "\u007f", "\u0080", "\u009f"]) {
      expect(outcomeOf(() => read(`lap${control}top`))).toEqual({
        code: "invalid_shape",
        message: "access event.eventId may not hold a control character",
      });
    }
    expect(read("lap\u00a0\u200b\u2028top")).toBe("lap\u00a0\u200b\u2028top");
  });
});

describe("artifact signer parity with the TypeScript parser", () => {
  test("a name designates the key it did", async () => {
    await fc.assert(
      fc.property(signerName, (name) => {
        expect(parseArtifactSigner(name)).toEqual(
          legacyParseArtifactSigner(name),
        );
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("two names designate the same authority when they did", async () => {
    await fc.assert(
      fc.property(signerName, signerName, fc.boolean(), (left, other, same) => {
        const right = same ? left : other;
        expect(sameArtifactSignerDevice(left, right)).toBe(
          legacySameArtifactSignerDevice(left, right),
        );
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("a device is named, or refused, as it was", async () => {
    const part = fc.oneof(
      deviceId,
      hex(64),
      anyText,
      deviceId.map((id) => id.toUpperCase()),
      deviceId.map((id) => `${id}:`),
      hex(63),
      hex(65),
    );
    await fc.assert(
      fc.property(part, part, (id, stateHash) => {
        expect(
          outcomeOf(() => deviceSignerName({ deviceId: id, stateHash })),
        ).toEqual(outcomeOf(() => legacyDeviceSignerName(id, stateHash)));
      }),
      { numRuns: PROPERTY_RUNS },
    );
    await fc.assert(
      fc.property(deviceId, hex(64), (id, stateHash) => {
        const name = deviceSignerName({ deviceId: id, stateHash });
        expect(name).toBe(legacyDeviceSignerName(id, stateHash));
        expect(parseArtifactSigner(name)).toEqual({
          kind: "device",
          deviceId: id,
          stateHash,
        });
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });
});

/*
 * A name is untrusted, and the core's memory does not shrink once it has
 * grown: a name of any size must be refused, or taken for a root name, without
 * being copied into the core.
 */
describe("a name of any size", () => {
  const huge = "a".repeat(4 * 1024 * 1024);
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const stateHash = "a".repeat(64);

  test("a signed name past its limit is refused before it reaches the core", () => {
    const check = spyOn(canonicalClient, "checkSignedName");
    for (const name of [huge, `${huge}\ud800`, "a".repeat(129)]) {
      expect(
        outcomeOf(() => readAccessEventName({ eventId: name }, "eventId")),
      ).toEqual({
        code: "invalid_shape",
        message: `access event.eventId may be at most ${MAX_ACCESS_EVENT_NAME_LENGTH} characters`,
      });
    }
    expect(check).not.toHaveBeenCalled();
    // A name within the limit is the core's to judge.
    expect(readAccessEventName({ eventId: "laptop" }, "eventId")).toBe(
      "laptop",
    );
    expect(check).toHaveBeenCalledTimes(1);
  });

  test("only a name of a device signer name's length reaches the core", () => {
    const parse = spyOn(canonicalClient, "parseArtifactSigner");
    const name = deviceSignerName({ deviceId, stateHash });
    for (const other of [huge, "", "root", name.slice(1), `${name} `]) {
      expect(parseArtifactSigner(other)).toEqual({ kind: "root" });
      expect(sameArtifactSignerDevice(other, huge)).toBe(true);
    }
    expect(sameArtifactSignerDevice(huge, `${huge}b`)).toBe(true);
    expect(parse).not.toHaveBeenCalled();

    expect(parseArtifactSigner(name).kind).toBe("device");
    // The right length is not enough: the core still decides.
    expect(parseArtifactSigner("x".repeat(name.length))).toEqual({
      kind: "root",
    });
    expect(parse).toHaveBeenCalledTimes(2);
    expect(sameArtifactSignerDevice(name, huge)).toBe(false);
    expect(sameArtifactSignerDevice(huge, name)).toBe(false);
    expect(sameArtifactSignerDevice(name, name)).toBe(true);
  });

  test("a device or state of the wrong length is refused before the core", () => {
    const named = spyOn(canonicalClient, "deviceSignerName");
    for (const input of [
      { deviceId: huge, stateHash },
      { deviceId, stateHash: huge },
      { deviceId: `${deviceId}0`, stateHash },
      { deviceId, stateHash: stateHash.slice(1) },
    ]) {
      expect(() => deviceSignerName(input)).toThrow(
        "device signer name needs a device id and a state hash",
      );
    }
    expect(named).not.toHaveBeenCalled();
    // The right lengths are not enough: the core still decides.
    expect(() =>
      deviceSignerName({ deviceId: "x".repeat(36), stateHash }),
    ).toThrow("device signer name needs a device id and a state hash");
    expect(named).toHaveBeenCalledTimes(1);
  });
});

test("an answer that names no outcome is a fault, not an acceptance", () => {
  const answered = canonicalClient.checkSignedName({
    name: "laptop",
    maxLength: MAX_ACCESS_EVENT_NAME_LENGTH,
    label: "access event.eventId",
  });
  expect(answered.outcome.case).toBe("accepted");
  spyOn(canonicalClient, "checkSignedName").mockReturnValue({
    ...answered,
    outcome: { case: undefined, value: undefined },
  });
  expect(() => readAccessEventName({ eventId: "laptop" }, "eventId")).toThrow(
    "neither a result nor a keying refusal",
  );
});
