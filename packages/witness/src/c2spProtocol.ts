import {
  type createPrivateKey,
  createPublicKey,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import {
  C2SP_KEY_ID_BYTES,
  C2SP_NOTE_SIG_PREFIX,
  decodeCanonicalBase64ExactLength,
  ED25519_SIGNATURE_BYTES,
  isValidC2spKeyName,
  isValidC2spOrigin,
  type ParsedC2spVkey,
  parseCanonicalDecimal,
} from "@tearleads/api-shared/c2sp";
import { RFC6962_EMPTY_TREE_HASH_HEX } from "./rfc9162Consistency";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const DIGEST_BYTES = 32;
const MAX_CONSISTENCY_PROOF_LINES = 63;
const MAX_NOTE_SIGNATURES = 32;

export interface ParsedNoteSignature {
  readonly keyId: Uint8Array;
  readonly keyName: string;
  readonly signature: Uint8Array;
}

export interface ParsedAddCheckpointRequest {
  readonly noteBody: string;
  readonly oldSize: number;
  readonly origin: string;
  readonly proofNodes: readonly Uint8Array[];
  readonly rootHash: Uint8Array;
  readonly rootHashHex: string;
  readonly signatures: readonly ParsedNoteSignature[];
  readonly treeSize: number;
}

function decodeCanonicalBase64MinLength(
  input: string,
  minLength: number,
): Uint8Array | null {
  if (input.length === 0 || input.length % 4 !== 0) {
    return null;
  }
  const decoded = Buffer.from(input, "base64");
  if (decoded.length < minLength || decoded.toString("base64") !== input) {
    return null;
  }
  return new Uint8Array(decoded);
}

function parseNoteSignatureLine(line: string): ParsedNoteSignature {
  if (!line.startsWith(C2SP_NOTE_SIG_PREFIX)) {
    throw new Error("Signature line must start with em-dash prefix");
  }
  const rest = line.slice(C2SP_NOTE_SIG_PREFIX.length);
  const spaceIndex = rest.indexOf(" ");
  if (spaceIndex <= 0 || rest.indexOf(" ", spaceIndex + 1) !== -1) {
    throw new Error("Signature line must contain exactly one space separator");
  }
  const keyName = rest.slice(0, spaceIndex);
  if (!isValidC2spKeyName(keyName)) {
    throw new Error("Signature key name is invalid");
  }
  const encoded = rest.slice(spaceIndex + 1);
  // C2SP signed-note signature payloads carry a 4-byte key ID plus a
  // key-type-specific signature (e.g. 64 bytes for Ed25519 0x01 or 72 bytes
  // for cosignature/v1 0x04). Accept any canonical >=4-byte payload here so
  // unknown keys with non-68-byte payloads are ignored rather than rejected.
  const decoded = decodeCanonicalBase64MinLength(encoded, C2SP_KEY_ID_BYTES);
  if (decoded === null) {
    throw new Error(
      "Signature payload must be canonical base64 of at least 4 bytes",
    );
  }
  return {
    keyId: new Uint8Array(decoded.subarray(0, C2SP_KEY_ID_BYTES)),
    keyName,
    signature: new Uint8Array(decoded.subarray(C2SP_KEY_ID_BYTES)),
  };
}

function parseProofHeader(headerSection: string): {
  readonly oldSize: number;
  readonly proofNodes: readonly Uint8Array[];
} {
  const headerLines = headerSection.split("\n");
  const oldLine = headerLines[0];
  if (oldLine === undefined || !oldLine.startsWith("old ")) {
    throw new Error("First line must begin with 'old '");
  }
  const oldSize = parseCanonicalDecimal(oldLine.slice(4), "old size");
  const proofLines = headerLines.slice(1);
  if (proofLines.length > MAX_CONSISTENCY_PROOF_LINES) {
    throw new Error("Consistency proof exceeds 63 lines");
  }
  const proofNodes: Uint8Array[] = [];
  for (const proofLine of proofLines) {
    const node = decodeCanonicalBase64ExactLength(proofLine, DIGEST_BYTES);
    if (node === null) {
      throw new Error("Consistency proof line must be 32-byte base64");
    }
    proofNodes.push(node);
  }
  return { oldSize, proofNodes };
}

function parseCheckpointNoteBody(
  rawNoteBody: string,
  oldSize: number,
): {
  readonly noteBody: string;
  readonly origin: string;
  readonly rootHash: Uint8Array;
  readonly rootHashHex: string;
  readonly treeSize: number;
} {
  const bodyLines = rawNoteBody.split("\n");
  if (bodyLines.length < 3) {
    throw new Error("Checkpoint note body must contain at least 3 lines");
  }
  const origin = bodyLines[0] ?? "";
  if (!isValidC2spOrigin(origin)) {
    throw new Error("Checkpoint origin is not a valid C2SP origin");
  }
  const treeSize = parseCanonicalDecimal(bodyLines[1] ?? "", "tree size");
  if (oldSize > treeSize) {
    throw new Error("old size must not exceed checkpoint tree size");
  }
  const rootHash = decodeCanonicalBase64ExactLength(
    bodyLines[2] ?? "",
    DIGEST_BYTES,
  );
  if (rootHash === null) {
    throw new Error("Checkpoint root hash must be canonical 32-byte base64");
  }
  const rootHashHex = Buffer.from(rootHash).toString("hex");
  if (treeSize === 0 && rootHashHex !== RFC6962_EMPTY_TREE_HASH_HEX) {
    throw new Error("Empty tree checkpoint must carry RFC 6962 empty root");
  }
  if (bodyLines.slice(3).some((extLine) => extLine.length === 0)) {
    throw new Error("Checkpoint note body must not contain empty lines");
  }
  return {
    noteBody: `${rawNoteBody}\n`,
    origin,
    rootHash,
    rootHashHex,
    treeSize,
  };
}

/**
 * Parses a C2SP `tlog-witness` `POST /add-checkpoint` request body:
 * `old <size>\n<base64 proof lines...>\n\n<noteBody>\n<signature lines...>\n`.
 */
export function parseAddCheckpointRequest(
  bodyText: string,
): ParsedAddCheckpointRequest {
  if (bodyText.includes("\r") || !bodyText.endsWith("\n")) {
    throw new Error("Request body must use LF line endings and trailing LF");
  }
  const headerSplit = bodyText.indexOf("\n\n");
  if (headerSplit === -1) {
    throw new Error("Missing blank line between proof header and signed note");
  }
  const { oldSize, proofNodes } = parseProofHeader(
    bodyText.slice(0, headerSplit),
  );
  const signedNote = bodyText.slice(headerSplit + 2);
  const noteSplit = signedNote.indexOf("\n\n");
  if (noteSplit === -1) {
    throw new Error("Signed note is missing blank line before signatures");
  }
  const sigSection = signedNote.slice(noteSplit + 2);
  if (sigSection.includes("\n\n")) {
    throw new Error(
      "Signed note signature section must not contain blank lines",
    );
  }
  const parsedBody = parseCheckpointNoteBody(
    signedNote.slice(0, noteSplit),
    oldSize,
  );
  const sigLines = sigSection.slice(0, -1).split("\n");
  if (sigLines.length === 0 || sigLines.length > MAX_NOTE_SIGNATURES) {
    throw new Error("Signed note must contain 1 to 32 signature lines");
  }
  return {
    ...parsedBody,
    oldSize,
    proofNodes,
    signatures: sigLines.map(parseNoteSignatureLine),
  };
}

function keyIdsEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

/**
 * Verifies that at least one signature on `parsed` matches the allowed log's
 * Ed25519 (`0x01`) C2SP verifier key over `parsed.noteBody`.
 */
export function verifyLogNoteSignature(
  parsed: ParsedAddCheckpointRequest,
  expectedLogVkey: ParsedC2spVkey,
): boolean {
  const publicKey = createPublicKey({
    format: "der",
    key: Buffer.concat([
      ED25519_SPKI_PREFIX,
      Buffer.from(expectedLogVkey.publicKey),
    ]),
    type: "spki",
  });
  const payload = Buffer.from(parsed.noteBody, "utf8");
  for (const sig of parsed.signatures) {
    if (
      sig.keyName !== expectedLogVkey.keyName ||
      !keyIdsEqual(sig.keyId, expectedLogVkey.keyId) ||
      sig.signature.byteLength !== ED25519_SIGNATURE_BYTES
    ) {
      continue;
    }
    if (nodeVerify(null, payload, publicKey, Buffer.from(sig.signature))) {
      return true;
    }
  }
  return false;
}

/**
 * Signs a C2SP `tlog-cosignature` (`cosignature/v1`, key type `0x04`) line for
 * `noteBody` at `timestampUnixSeconds`.
 */
export function signC2spCosignatureV1Line(input: {
  readonly keyId: Uint8Array;
  readonly noteBody: string;
  readonly privateKey: ReturnType<typeof createPrivateKey>;
  readonly timestampUnixSeconds: number;
  readonly witnessId: string;
}): string {
  if (
    !Number.isSafeInteger(input.timestampUnixSeconds) ||
    input.timestampUnixSeconds < 0
  ) {
    throw new RangeError(
      "Cosignature timestamp must be a non-negative integer",
    );
  }
  const signedPayload = `cosignature/v1\ntime ${input.timestampUnixSeconds}\n${input.noteBody}`;
  const signature = nodeSign(
    null,
    Buffer.from(signedPayload, "utf8"),
    input.privateKey,
  );
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(BigInt(input.timestampUnixSeconds));
  const encoded = Buffer.concat([
    Buffer.from(input.keyId),
    tsBuf,
    signature,
  ]).toString("base64");
  return `${C2SP_NOTE_SIG_PREFIX}${input.witnessId} ${encoded}\n`;
}
