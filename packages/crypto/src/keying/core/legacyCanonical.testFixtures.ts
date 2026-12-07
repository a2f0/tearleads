import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { KeyingVerificationError } from "./verificationError";

/*
 * The TypeScript canonical JSON serializer, comparator, signed-name reader, and
 * signer-name parser as they were before `@tearleads/core` took them over
 * (#3682). Kept for tests only: every signature and hash made before the move
 * covers these bytes, so the core is held to them.
 */

type LegacyJson =
  | boolean
  | number
  | string
  | null
  | readonly LegacyJson[]
  | { readonly [key: string]: LegacyJson };

function refuse(message: string): never {
  throw new KeyingVerificationError("invalid_shape", message);
}

function legacyCompareCanonicalStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** `normalizeCanonicalJsonValue` before the move. */
export function legacyNormalize(value: unknown, label: string): LegacyJson {
  if (typeof value === "string" && !value.isWellFormed()) {
    refuse(`${label} must be well-formed Unicode`);
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      refuse(`${label} contains a non-finite number`);
    }
    if (Object.is(value, -0)) {
      refuse(`${label} contains negative zero`);
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) =>
      legacyNormalize(item, `${label}[${index}]`),
    );
  }

  if (!isPlainObject(value)) {
    refuse(`${label} must be canonical JSON`);
  }

  return Object.fromEntries(
    Object.keys(value)
      .sort(legacyCompareCanonicalStrings)
      .map((key) => {
        if (!key.isWellFormed()) {
          refuse(`${label} property name must be well-formed Unicode`);
        }
        const item = value[key];
        if (item === undefined) {
          refuse(`${label}.${key} is undefined`);
        }
        return [key, legacyNormalize(item, `${label}.${key}`)];
      }),
  );
}

function legacyStringify(value: LegacyJson): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => legacyStringify(item)).join(",")}]`;
  }
  if (!isPlainObject(value)) {
    refuse("payload must be canonical JSON");
  }
  return `{${Object.keys(value)
    .sort(legacyCompareCanonicalStrings)
    .map((key) => {
      const item = value[key];
      if (item === undefined) {
        refuse(`payload.${key} is undefined`);
      }
      return `${JSON.stringify(key)}:${legacyStringify(item)}`;
    })
    .join(",")}}`;
}

/** `serializeKeyingCanonicalJson` before the move. */
export function legacySerializeCanonicalJson(value: unknown): string {
  return legacyStringify(legacyNormalize(value, "payload"));
}

/** The text `encodeDomainPayload` encoded before the move. */
export function legacyDomainFrame(domain: string, payload: unknown): string {
  return legacySerializeCanonicalJson({ domain, payload });
}

/** `readSignedName` before the move, for a name already read as a string. */
export function legacyCheckSignedName(
  name: string,
  maxLength: number,
  label: string,
): void {
  if (name.length === 0) {
    refuse(`${label} must be a string`);
  }
  if (name.length > maxLength) {
    refuse(`${label} may be at most ${maxLength} characters`);
  }
  if (!name.isWellFormed()) {
    refuse(`${label} must be well-formed Unicode`);
  }
  if (/\p{Cc}/u.test(name)) {
    refuse(`${label} may not hold a control character`);
  }
}

const LEGACY_DEVICE_SIGNER_NAME =
  /^device:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{64})$/;

type LegacyArtifactSigner =
  | { readonly kind: "root" }
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly stateHash: string;
    };

export function legacyDeviceSignerName(
  deviceId: string,
  stateHash: string,
): string {
  const name = `device:${deviceId}:${stateHash}`;
  if (!LEGACY_DEVICE_SIGNER_NAME.test(name)) {
    throw new Error("device signer name needs a device id and a state hash");
  }
  return name;
}

export function legacyParseArtifactSigner(
  deviceName: string,
): LegacyArtifactSigner {
  const match = LEGACY_DEVICE_SIGNER_NAME.exec(deviceName);
  const [, deviceId, stateHash] = match ?? [];
  return deviceId && stateHash
    ? { kind: "device", deviceId, stateHash }
    : { kind: "root" };
}

export function legacySameArtifactSignerDevice(
  left: string,
  right: string,
): boolean {
  const a = legacyParseArtifactSigner(left);
  const b = legacyParseArtifactSigner(right);
  if (a.kind === "root" && b.kind === "root") return true;
  return left === right;
}
