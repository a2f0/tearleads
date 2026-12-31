import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  C2SP_NOTE_SIG_PREFIX,
  computeC2spKeyId,
  decodeCanonicalBase64ExactLength,
  deriveEd25519KeyPairFromSeed,
  ED25519_SIGNATURE_BYTES,
  formatC2spVkey,
  isValidC2spKeyName,
  isValidC2spOrigin,
  parseC2spVkey,
  parseCanonicalDecimal,
} from "@tearleads/api-shared/c2sp";
import type { TransparencyStoredCheckpoint } from "@tearleads/api-shared/schema";

export {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  decodeCanonicalBase64ExactLength,
  isValidC2spKeyName,
  isValidC2spOrigin,
  parseC2spVkey,
};

const LOWERCASE_HEX_32_REGEX = /^[0-9a-f]{64}$/u;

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
  const { publicKey } = deriveEd25519KeyPairFromSeed(c2spEd25519Seed);
  return {
    c2spLogVkey: formatC2spVkey(logId, C2SP_ED25519_SIG_TYPE, publicKey),
    publicKey,
  };
}

/**
 * Strictly parses a `409 Conflict` `text/x.tlog.size` witness response body
 * (`<decimalTreeSize>\n`) into a safe non-negative integer.
 */
export function parseC2spTlogSizeBody(body: string): number {
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  return parseCanonicalDecimal(trimmed, "Witness text/x.tlog.size");
}
