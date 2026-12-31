import { describe, expect, test } from "bun:test";
import {
  createPublicKey,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  deriveEd25519KeyPairFromSeed,
  formatC2spVkey,
  parseC2spVkey,
} from "@tearleads/api-shared/c2sp";
import {
  parseAddCheckpointRequest,
  signC2spCosignatureV1Line,
  verifyLogNoteSignature,
} from "./c2spProtocol";
import { RFC6962_EMPTY_TREE_HASH_HEX } from "./rfc9162Consistency";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function signTestNote(input: {
  readonly keyPair: ReturnType<typeof deriveEd25519KeyPairFromSeed>;
  readonly noteBody: string;
  readonly origin: string;
}): string {
  const keyId = computeC2spKeyId(
    input.origin,
    C2SP_ED25519_SIG_TYPE,
    input.keyPair.publicKey,
  );
  const sig = nodeSign(
    null,
    Buffer.from(input.noteBody, "utf8"),
    input.keyPair.privateKey,
  );
  const encoded = Buffer.concat([Buffer.from(keyId), sig]).toString("base64");
  return `${input.noteBody}\n\u2014 ${input.origin} ${encoded}\n`;
}

describe("c2spProtocol", () => {
  test("round-trips C2SP 0x01 and 0x04 vkeys and rejects tampered key IDs", () => {
    const keyPair = deriveEd25519KeyPairFromSeed(new Uint8Array(32).fill(0x21));
    const logVkey = formatC2spVkey(
      "transparency.tearleads.com/v1/staging",
      C2SP_ED25519_SIG_TYPE,
      keyPair.publicKey,
    );
    const parsedLog = parseC2spVkey(logVkey);
    expect(parsedLog.keyName).toBe("transparency.tearleads.com/v1/staging");
    expect(parsedLog.sigType).toBe(C2SP_ED25519_SIG_TYPE);
    expect(parsedLog.publicKey).toEqual(keyPair.publicKey);

    const witnessVkey = formatC2spVkey(
      "witness-staging.tearleads.com/w1",
      C2SP_COSIGNATURE_V1_SIG_TYPE,
      keyPair.publicKey,
    );
    const parsedWitness = parseC2spVkey(witnessVkey);
    expect(parsedWitness.sigType).toBe(C2SP_COSIGNATURE_V1_SIG_TYPE);

    const tampered = logVkey.replace(`+${parsedLog.keyIdHex}+`, "+00000000+");
    expect(() => parseC2spVkey(tampered)).toThrow("key ID does not match");
  });

  test("parses add-checkpoint requests (including map-root extensions) and verifies log signatures", () => {
    const origin = "transparency.tearleads.com/v1/prod";
    const logKeys = deriveEd25519KeyPairFromSeed(new Uint8Array(32).fill(0x31));
    const logVkey = parseC2spVkey(
      formatC2spVkey(origin, C2SP_ED25519_SIG_TYPE, logKeys.publicKey),
    );
    const rootHex = "ab".repeat(32);
    const rootB64 = Buffer.from(rootHex, "hex").toString("base64");
    const mapRootHex = "cd".repeat(32);
    const noteBody = `${origin}\n12\n${rootB64}\nmap-root ${mapRootHex}\n`;
    const proofHashB64 = Buffer.alloc(32, 0x77).toString("base64");
    const requestBody = `old 4\n${proofHashB64}\n\n${signTestNote({
      keyPair: logKeys,
      noteBody,
      origin,
    })}`;

    const parsed = parseAddCheckpointRequest(requestBody);
    expect(parsed.oldSize).toBe(4);
    expect(parsed.treeSize).toBe(12);
    expect(parsed.origin).toBe(origin);
    expect(parsed.rootHashHex).toBe(rootHex);
    expect(parsed.proofNodes).toHaveLength(1);
    expect(parsed.noteBody).toBe(noteBody);
    expect(verifyLogNoteSignature(parsed, logVkey)).toBe(true);

    const otherKeys = deriveEd25519KeyPairFromSeed(
      new Uint8Array(32).fill(0x32),
    );
    const otherVkey = parseC2spVkey(
      formatC2spVkey(origin, C2SP_ED25519_SIG_TYPE, otherKeys.publicKey),
    );
    expect(verifyLogNoteSignature(parsed, otherVkey)).toBe(false);

    // Extra 76-byte cosignature/v1 line from an unknown witness key must be
    // ignored per C2SP signed-note rather than rejecting the whole note.
    const witnessKeys = deriveEd25519KeyPairFromSeed(
      new Uint8Array(32).fill(0x33),
    );
    const cosigLine = signC2spCosignatureV1Line({
      keyId: computeC2spKeyId(
        "other-witness.example/w1",
        C2SP_COSIGNATURE_V1_SIG_TYPE,
        witnessKeys.publicKey,
      ),
      noteBody,
      privateKey: witnessKeys.privateKey,
      timestampUnixSeconds: 1_760_000_000,
      witnessId: "other-witness.example/w1",
    });
    const parsedWithCosig = parseAddCheckpointRequest(
      `${requestBody}${cosigLine}`,
    );
    expect(parsedWithCosig.signatures).toHaveLength(2);
    expect(verifyLogNoteSignature(parsedWithCosig, logVkey)).toBe(true);
  });

  test("rejects malformed add-checkpoint bodies", () => {
    const origin = "transparency.tearleads.com/v1/staging";
    const logKeys = deriveEd25519KeyPairFromSeed(new Uint8Array(32).fill(0x41));
    const emptyB64 = Buffer.from(RFC6962_EMPTY_TREE_HASH_HEX, "hex").toString(
      "base64",
    );
    const nonEmptyB64 = Buffer.alloc(32, 0x11).toString("base64");

    const badEmptyNote = signTestNote({
      keyPair: logKeys,
      noteBody: `${origin}\n0\n${nonEmptyB64}\n`,
      origin,
    });
    expect(() => parseAddCheckpointRequest(`old 0\n\n${badEmptyNote}`)).toThrow(
      "RFC 6962 empty root",
    );

    const rollbackNote = signTestNote({
      keyPair: logKeys,
      noteBody: `${origin}\n2\n${nonEmptyB64}\n`,
      origin,
    });
    expect(() => parseAddCheckpointRequest(`old 5\n\n${rollbackNote}`)).toThrow(
      "old size must not exceed",
    );

    const crlfNote = signTestNote({
      keyPair: logKeys,
      noteBody: `${origin}\n0\n${emptyB64}\n`,
      origin,
    });
    expect(() => parseAddCheckpointRequest(`old 0\r\n\r\n${crlfNote}`)).toThrow(
      "LF line endings",
    );
  });

  test("produces verifiable C2SP cosignature/v1 lines", () => {
    const witnessId = "witness.tearleads.com/w1";
    const witnessKeys = deriveEd25519KeyPairFromSeed(
      new Uint8Array(32).fill(0x55),
    );
    const keyId = computeC2spKeyId(
      witnessId,
      C2SP_COSIGNATURE_V1_SIG_TYPE,
      witnessKeys.publicKey,
    );
    const noteBody = `transparency.tearleads.com/v1/prod\n0\n${Buffer.from(RFC6962_EMPTY_TREE_HASH_HEX, "hex").toString("base64")}\n`;
    const ts = 1_760_000_123;

    const line = signC2spCosignatureV1Line({
      keyId,
      noteBody,
      privateKey: witnessKeys.privateKey,
      timestampUnixSeconds: ts,
      witnessId,
    });

    expect(line.startsWith(`\u2014 ${witnessId} `)).toBe(true);
    expect(line.endsWith("\n")).toBe(true);
    const b64 = line.slice(`\u2014 ${witnessId} `.length, -1);
    const raw = Buffer.from(b64, "base64");
    expect(raw.length).toBe(4 + 8 + 64);
    expect(Buffer.from(raw.subarray(0, 4)).toString("hex")).toBe(
      Buffer.from(keyId).toString("hex"),
    );
    expect(Number(raw.readBigUInt64BE(4))).toBe(ts);

    const pub = createPublicKey({
      format: "der",
      key: Buffer.concat([
        ED25519_SPKI_PREFIX,
        Buffer.from(witnessKeys.publicKey),
      ]),
      type: "spki",
    });
    const signedPayload = `cosignature/v1\ntime ${ts}\n${noteBody}`;
    expect(
      nodeVerify(
        null,
        Buffer.from(signedPayload, "utf8"),
        pub,
        raw.subarray(12),
      ),
    ).toBe(true);
  });
});
