import { describe, expect, test } from "bun:test";
import {
  MAX_ACCESS_EVENT_NAME_LENGTH,
  MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH,
} from "@tearleads/validators/util";
import fc from "fast-check";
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
} from "./signedName";
import { KeyingVerificationError } from "./verificationError";

/*
 * `@tearleads/core` decides what a signed name may be and which key a signed
 * device name designates. It is held to the TypeScript it replaced, kept in
 * legacyCanonical.testFixtures.ts.
 */

const PROPERTY_RUNS = 300;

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
  test("the core judges a well-formed name as the reader did", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          wellFormedText,
          boundedName.filter((name) => name.isWellFormed()),
        ),
        fc.integer({ min: 0, max: 140 }),
        (name, maxLength) => {
          const { refusal } = canonicalClient.checkSignedName({
            name,
            maxLength,
            label: "record.name",
          });
          const judged: unknown = refusal
            ? { code: "invalid_shape", message: refusal.message }
            : { value: undefined };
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

  test("each reader accepts and refuses the names it did", () => {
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
    fc.assert(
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
          if (
            typeof name === "string" &&
            name.length > maxLength &&
            !name.isWellFormed()
          ) {
            // The one message that moved: a name both too long and holding a
            // lone surrogate is refused for the surrogate, which is judged
            // before the name can be handed to the core.
            expect(actual).toEqual({
              code: "invalid_shape",
              message: `${label} must be well-formed Unicode`,
            });
            expect(expected).toEqual({
              code: "invalid_shape",
              message: `${label} may be at most ${maxLength} characters`,
            });
            return;
          }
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
  test("a name designates the key it did", () => {
    fc.assert(
      fc.property(signerName, (name) => {
        expect(parseArtifactSigner(name)).toEqual(
          legacyParseArtifactSigner(name),
        );
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("two names designate the same authority when they did", () => {
    fc.assert(
      fc.property(signerName, signerName, fc.boolean(), (left, other, same) => {
        const right = same ? left : other;
        expect(sameArtifactSignerDevice(left, right)).toBe(
          legacySameArtifactSignerDevice(left, right),
        );
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test("a device is named, or refused, as it was", () => {
    const part = fc.oneof(
      deviceId,
      hex(64),
      anyText,
      deviceId.map((id) => id.toUpperCase()),
      deviceId.map((id) => `${id}:`),
      hex(63),
      hex(65),
    );
    fc.assert(
      fc.property(part, part, (id, stateHash) => {
        expect(
          outcomeOf(() => deviceSignerName({ deviceId: id, stateHash })),
        ).toEqual(outcomeOf(() => legacyDeviceSignerName(id, stateHash)));
      }),
      { numRuns: PROPERTY_RUNS },
    );
    fc.assert(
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
