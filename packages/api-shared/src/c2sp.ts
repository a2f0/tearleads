import { createHash, createPrivateKey } from "node:crypto";

export const C2SP_ED25519_SIG_TYPE = 0x01;
export const C2SP_COSIGNATURE_V1_SIG_TYPE = 0x04;
export const C2SP_KEY_ID_BYTES = 4;
export const C2SP_NOTE_SIG_PREFIX = "\u2014 ";
export const ED25519_SIGNATURE_BYTES = 64;

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
const ED25519_SEED_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const MAX_C2SP_ORIGIN_LENGTH = 256;
const LOWERCASE_HEX_8_REGEX = /^[0-9a-f]{8}$/u;
const CANONICAL_DECIMAL_REGEX = /^(?:0|[1-9][0-9]*)$/u;

export interface ParsedC2spVkey {
  readonly keyId: Uint8Array;
  readonly keyIdHex: string;
  readonly keyName: string;
  readonly publicKey: Uint8Array;
  readonly sigType: number;
}

export function isValidC2spKeyName(name: string): boolean {
  if (name.length === 0) {
    return false;
  }
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code < 0x21 || code > 0x7e || code === 0x2b) {
      return false;
    }
  }
  return true;
}

/** Validates a schema-less C2SP `tlog-checkpoint` origin (`logId`). */
export function isValidC2spOrigin(origin: string): boolean {
  if (
    origin.length > MAX_C2SP_ORIGIN_LENGTH ||
    !isValidC2spKeyName(origin) ||
    origin.startsWith("/") ||
    origin.endsWith("/") ||
    origin.includes("://") ||
    origin.includes("//")
  ) {
    return false;
  }
  return !origin
    .split("/")
    .some((segment) => segment === "." || segment === "..");
}

export function decodeCanonicalBase64ExactLength(
  input: string,
  expectedLength: number,
): Uint8Array | null {
  if (input.length === 0 || input.length % 4 !== 0) {
    return null;
  }
  const decoded = Buffer.from(input, "base64");
  if (decoded.length !== expectedLength) {
    return null;
  }
  if (decoded.toString("base64") !== input) {
    return null;
  }
  return new Uint8Array(decoded);
}

/**
 * Computes the 4-byte C2SP `signed-note` key ID:
 * `SHA-256(keyName || "\n" || sigType || publicKey)[..4]`.
 */
export function computeC2spKeyId(
  keyName: string,
  sigType: number,
  publicKey: Uint8Array,
): Uint8Array {
  if (publicKey.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new RangeError("C2SP Ed25519 public key must be 32 bytes");
  }
  const digest = createHash("sha256")
    .update(keyName, "utf8")
    .update("\n", "utf8")
    .update(Uint8Array.of(sigType))
    .update(publicKey)
    .digest();
  return new Uint8Array(digest.subarray(0, C2SP_KEY_ID_BYTES));
}

export function formatC2spVkey(
  keyName: string,
  sigType: number,
  publicKey: Uint8Array,
): string {
  if (!isValidC2spKeyName(keyName)) {
    throw new Error("C2SP key name is invalid");
  }
  const keyIdHex = Buffer.from(
    computeC2spKeyId(keyName, sigType, publicKey),
  ).toString("hex");
  const material = Buffer.concat([
    Buffer.from([sigType]),
    Buffer.from(publicKey),
  ]).toString("base64");
  return `${keyName}+${keyIdHex}+${material}`;
}

/**
 * Parses and validates a C2SP `signed-note` verifier key string
 * (`<name>+<8-hex>+<base64(sigType||pk)>`) matching Rust `parse_c2sp_vkey`.
 */
export function parseC2spVkey(vkey: string): ParsedC2spVkey {
  const firstPlus = vkey.indexOf("+");
  if (firstPlus <= 0) {
    throw new Error(
      "C2SP vkey must contain '+'-separated name, key ID, and key",
    );
  }
  const secondPlus = vkey.indexOf("+", firstPlus + 1);
  if (secondPlus <= firstPlus + 1) {
    throw new Error(
      "C2SP vkey must contain '+'-separated name, key ID, and key",
    );
  }
  const keyName = vkey.slice(0, firstPlus);
  const keyIdHex = vkey.slice(firstPlus + 1, secondPlus);
  const materialB64 = vkey.slice(secondPlus + 1);

  if (!isValidC2spKeyName(keyName)) {
    throw new Error("C2SP vkey name is invalid");
  }
  if (!LOWERCASE_HEX_8_REGEX.test(keyIdHex)) {
    throw new Error("C2SP vkey key ID must be 8 lowercase hex characters");
  }
  const material = decodeCanonicalBase64ExactLength(
    materialB64,
    1 + ED25519_PUBLIC_KEY_BYTES,
  );
  if (material === null) {
    throw new Error("C2SP vkey material must be canonical base64 of 33 bytes");
  }
  const sigType = material[0];
  if (
    sigType !== C2SP_ED25519_SIG_TYPE &&
    sigType !== C2SP_COSIGNATURE_V1_SIG_TYPE
  ) {
    throw new Error("C2SP vkey signature type must be 0x01 or 0x04");
  }
  const publicKey = new Uint8Array(material.subarray(1));
  const expectedKeyId = computeC2spKeyId(keyName, sigType, publicKey);
  const expectedKeyIdHex = Buffer.from(expectedKeyId).toString("hex");
  if (keyIdHex !== expectedKeyIdHex) {
    throw new Error("C2SP vkey key ID does not match public key hash");
  }
  return {
    keyId: expectedKeyId,
    keyIdHex: expectedKeyIdHex,
    keyName,
    publicKey,
    sigType,
  };
}

export function deriveEd25519KeyPairFromSeed(seed: Uint8Array): {
  readonly privateKey: ReturnType<typeof createPrivateKey>;
  readonly publicKey: Uint8Array;
} {
  if (seed.byteLength !== ED25519_SEED_BYTES) {
    throw new RangeError("Ed25519 seed must be 32 bytes");
  }
  const privateKey = createPrivateKey({
    format: "der",
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    type: "pkcs8",
  });
  const jwk = privateKey.export({ format: "jwk" });
  if (typeof jwk.x !== "string") {
    throw new Error("Failed to derive Ed25519 public key from seed");
  }
  const publicKey = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  if (publicKey.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error("Derived Ed25519 public key has unexpected length");
  }
  return { privateKey, publicKey };
}

export function parseCanonicalDecimal(raw: string, label: string): number {
  if (!CANONICAL_DECIMAL_REGEX.test(raw)) {
    throw new Error(`${label} must be a canonical non-negative integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || String(value) !== raw) {
    throw new Error(`${label} exceeds safe integer range`);
  }
  return value;
}

export type BoundedHttpTextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "invalid-utf8" | "too-large" };

function decodeUtf8Body(bytes: Uint8Array): BoundedHttpTextResult {
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { ok: false, reason: "invalid-utf8" };
  }
}

/**
 * Reads a `Request` or `Response` body as strict UTF-8 while enforcing an
 * incremental byte ceiling so oversized streams are cancelled before buffering.
 */
export async function readBoundedHttpTextBody(
  source: Pick<Request, "arrayBuffer" | "body">,
  maxBytes: number,
): Promise<BoundedHttpTextResult> {
  if (source.body === null) {
    const raw = new Uint8Array(await source.arrayBuffer());
    if (raw.byteLength > maxBytes) {
      return { ok: false, reason: "too-large" };
    }
    return decodeUtf8Body(raw);
  }
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeUtf8Body(merged);
}
