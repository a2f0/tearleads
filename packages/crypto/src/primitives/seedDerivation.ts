import { hkdfSha256Key, hmacSha256Tag, sha256 } from "./hashClient";
import { bytesToHex } from "./hex";

const textEncoder = new TextEncoder();

function toBytes(input: string | Uint8Array): Uint8Array {
  return typeof input === "string" ? textEncoder.encode(input) : input;
}

/** Lowercase hex SHA-256 digest over UTF-8 text or raw bytes. */
export function sha256Hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(toBytes(input)));
}

/** Raw 32-byte HMAC-SHA256 tag over UTF-8 text or raw bytes. */
export function hmacSha256(
  key: Uint8Array,
  data: string | Uint8Array,
): Uint8Array {
  return hmacSha256Tag(key, toBytes(data));
}

/** HKDF-SHA256 derived bytes matching Node's `hkdfSync("sha256", ...)`. */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: string | Uint8Array,
  info: string | Uint8Array,
  length: number,
): Uint8Array {
  return hkdfSha256Key(ikm, toBytes(salt), toBytes(info), length);
}
