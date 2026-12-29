import { createHash, createPrivateKey } from "node:crypto";
import type { TransparencyStoredCheckpoint } from "@tearleads/api-shared/schema";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export const C2SP_ED25519_SIG_TYPE = 0x01;
export const C2SP_COSIGNATURE_V1_SIG_TYPE = 0x04;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const C2SP_KEY_ID_BYTES = 4;
const C2SP_NOTE_SIG_PREFIX = "\u2014 ";
const LOWERCASE_HEX_32_REGEX = /^[0-9a-f]{64}$/u;
const LOWERCASE_HEX_8_REGEX = /^[0-9a-f]{8}$/u;
const CANONICAL_DECIMAL_REGEX = /^(?:0|[1-9][0-9]*)$/u;

export interface ParsedC2spVkey {
  readonly keyId: Uint8Array;
  readonly keyIdHex: string;
  readonly keyName: string;
  readonly publicKey: Uint8Array;
  readonly sigType: number;
}

const MAX_C2SP_ORIGIN_LENGTH = 256;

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
  const publicKey = material.subarray(1);
  const expectedKeyId = computeC2spKeyId(keyName, sigType, publicKey);
  const expectedKeyIdHex = Buffer.from(expectedKeyId).toString("hex");
  if (keyIdHex !== expectedKeyIdHex) {
    throw new Error("C2SP vkey key ID does not match public key hash");
  }
  return {
    keyId: expectedKeyId,
    keyIdHex: expectedKeyIdHex,
    keyName,
    publicKey: new Uint8Array(publicKey),
    sigType,
  };
}

/**
 * Formats a C2SP `tlog-checkpoint` canonical note body with trailing `\n`.
 */
function formatC2spCheckpointNoteBody(
  checkpoint: Pick<
    TransparencyStoredCheckpoint,
    "logId" | "logRoot" | "mapRoot" | "treeSize"
  >,
): string {
  if (!isValidC2spKeyName(checkpoint.logId)) {
    throw new Error("Checkpoint logId is not a valid C2SP origin");
  }
  if (!Number.isSafeInteger(checkpoint.treeSize) || checkpoint.treeSize < 0) {
    throw new Error("Checkpoint treeSize must be a safe non-negative integer");
  }
  if (!LOWERCASE_HEX_32_REGEX.test(checkpoint.logRoot)) {
    throw new Error("Checkpoint logRoot must be 64-character lowercase hex");
  }
  const rootB64 = Buffer.from(checkpoint.logRoot, "hex").toString("base64");
  let body = `${checkpoint.logId}\n${checkpoint.treeSize}\n${rootB64}\n`;
  if (checkpoint.mapRoot !== null) {
    if (!LOWERCASE_HEX_32_REGEX.test(checkpoint.mapRoot)) {
      throw new Error("Checkpoint mapRoot must be 64-character lowercase hex");
    }
    body += `map-root ${checkpoint.mapRoot}\n`;
  }
  return body;
}

/**
 * Reconstructs the exact C2SP `signed-note` (`noteBody + "\n" + sigLine`) for
 * `checkpoint` using the log's verified `c2spLogVkey`.
 */
export function reconstructC2spSignedNote(
  checkpoint: TransparencyStoredCheckpoint,
  c2spLogVkey: string,
): {
  readonly c2spLogPublicKey: Uint8Array;
  readonly noteBody: string;
  readonly signedNote: string;
} {
  if (checkpoint.c2spNoteSignature === null) {
    throw new Error("Checkpoint is missing auxiliary c2spNoteSignature");
  }
  const parsedVkey = parseC2spVkey(c2spLogVkey);
  if (parsedVkey.sigType !== C2SP_ED25519_SIG_TYPE) {
    throw new Error("Log c2spLogVkey must have Ed25519 signature type 0x01");
  }
  if (parsedVkey.keyName !== checkpoint.logId) {
    throw new Error("Log c2spLogVkey name does not match checkpoint logId");
  }
  const signatureBytes = decodeCanonicalBase64ExactLength(
    checkpoint.c2spNoteSignature,
    ED25519_SIGNATURE_BYTES,
  );
  if (signatureBytes === null) {
    throw new Error(
      "Checkpoint c2spNoteSignature must be canonical base64 of 64 bytes",
    );
  }
  const noteBody = formatC2spCheckpointNoteBody(checkpoint);
  const sigPayload = Buffer.concat([
    Buffer.from(parsedVkey.keyId),
    Buffer.from(signatureBytes),
  ]).toString("base64");
  const sigLine = `${C2SP_NOTE_SIG_PREFIX}${checkpoint.logId} ${sigPayload}\n`;
  return {
    c2spLogPublicKey: parsedVkey.publicKey,
    noteBody,
    signedNote: `${noteBody}\n${sigLine}`,
  };
}

/**
 * Builds the `c2sp.org/tlog-witness` `POST /add-checkpoint` request body:
 * `old <oldTreeSize>\n<base64 proof hash lines...>\n\n<c2spSignedNote>`.
 */
export function buildC2spAddCheckpointRequestBody(
  oldTreeSize: number,
  consistencyProofHex: readonly string[],
  c2spSignedNote: string,
): string {
  if (!Number.isSafeInteger(oldTreeSize) || oldTreeSize < 0) {
    throw new RangeError("oldTreeSize must be a safe non-negative integer");
  }
  const lines = [`old ${oldTreeSize}`];
  for (const hex of consistencyProofHex) {
    if (!LOWERCASE_HEX_32_REGEX.test(hex)) {
      throw new RangeError("Consistency proof node must be 64-char lower hex");
    }
    lines.push(Buffer.from(hex, "hex").toString("base64"));
  }
  return `${lines.join("\n")}\n\n${c2spSignedNote}`;
}

/**
 * Derives the C2SP `0x01` Ed25519 verifier key (`<logId>+<keyIdHex>+<base64>`)
 * and 32-byte raw public key from a 32-byte RFC 8032 Ed25519 seed.
 */
export function deriveC2spLogVkeyFromSeed(
  logId: string,
  c2spEd25519Seed: Uint8Array,
): { readonly c2spLogVkey: string; readonly publicKey: Uint8Array } {
  if (!isValidC2spOrigin(logId)) {
    throw new Error("C2SP logId is invalid");
  }
  if (c2spEd25519Seed.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new RangeError("C2SP Ed25519 seed must be 32 bytes");
  }
  const privateKey = createPrivateKey({
    format: "der",
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(c2spEd25519Seed)]),
    type: "pkcs8",
  });
  const jwk = privateKey.export({ format: "jwk" }) as { readonly x?: string };
  if (typeof jwk.x !== "string") {
    throw new Error("Failed to derive Ed25519 public key from C2SP seed");
  }
  const publicKey = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  if (publicKey.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error("Derived C2SP Ed25519 public key has unexpected length");
  }
  const keyIdHex = Buffer.from(
    computeC2spKeyId(logId, C2SP_ED25519_SIG_TYPE, publicKey),
  ).toString("hex");
  const material = Buffer.concat([
    Buffer.from([C2SP_ED25519_SIG_TYPE]),
    Buffer.from(publicKey),
  ]).toString("base64");
  return {
    c2spLogVkey: `${logId}+${keyIdHex}+${material}`,
    publicKey,
  };
}

/**
 * Strictly parses a `409 Conflict` `text/x.tlog.size` witness response body
 * (`<decimalTreeSize>\n`) into a safe non-negative integer.
 */
export function parseC2spTlogSizeBody(body: string): number {
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  if (!CANONICAL_DECIMAL_REGEX.test(trimmed)) {
    throw new Error(
      "Witness text/x.tlog.size body is not a canonical decimal integer",
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== trimmed) {
    throw new Error("Witness text/x.tlog.size exceeds safe integer range");
  }
  return parsed;
}
