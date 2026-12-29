import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, sign as nodeSign } from "node:crypto";
import {
  generateKemKeyPair,
  generateSigningKeyPair,
  KeyingVerificationError,
} from "@tearleads/crypto";
import {
  computeRfc6962LeafHash,
  computeTransparencyMerkleRoot,
  computeTransparencyNodeHash,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  parseC2spCosignatureLine,
  signRootIdentityPop,
  signTransparencyCheckpoint,
  verifyC2spCosignatureLine,
  verifyRootIdentityPop,
  verifyTransparencyCheckpoint,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "@tearleads/crypto/transparency";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

function ed25519KeyFromSeed(seed: Uint8Array) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });
  const jwk = privateKey.export({ format: "jwk" }) as { x: string };
  return {
    privateKey,
    publicKey: new Uint8Array(Buffer.from(jwk.x, "base64url")),
  };
}

function sha256HexBytes(...parts: readonly Uint8Array[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
  }
  return hash.digest("hex");
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

describe("@tearleads/crypto/transparency", () => {
  test("RFC 6962 leaf, node, root, inclusion, and consistency proofs verify and reject scheme mixing", async () => {
    const frames = ["leaf-0", "leaf-1", "leaf-2", "leaf-3", "leaf-4"];
    const leafHashes = await Promise.all(
      frames.map((frame) => computeRfc6962LeafHash(frame)),
    );
    for (let i = 0; i < frames.length; i += 1) {
      const expected = sha256HexBytes(
        Uint8Array.of(0x00),
        new TextEncoder().encode(frames[i] ?? ""),
      );
      expect(leafHashes[i]).toBe(expected);
    }

    const [l0 = "", l1 = ""] = leafHashes;
    expect(await computeTransparencyNodeHash(l0, l1, "rfc6962_binary")).toBe(
      sha256HexBytes(Uint8Array.of(0x01), hexToBytes(l0), hexToBytes(l1)),
    );

    const rfcRoot = await computeTransparencyMerkleRoot(
      leafHashes,
      "rfc6962_binary",
    );
    const canonicalRoot = await computeTransparencyMerkleRoot(leafHashes);
    expect(rfcRoot).not.toBe(canonicalRoot);

    const checkpoint = {
      logId: "transparency.tearleads.com/v1/prod",
      treeSize: 5,
      rootHash: rfcRoot,
    };
    const incProof = await createTransparencyInclusionProof(
      leafHashes,
      2,
      "rfc6962_binary",
    );
    const incOk = await verifyTransparencyInclusionProof({
      leafHash: leafHashes[2] ?? "",
      checkpoint,
      proof: incProof,
      scheme: "rfc6962_binary",
    });
    expect(incOk.ok).toBe(true);

    const incWrongScheme = await verifyTransparencyInclusionProof({
      leafHash: leafHashes[2] ?? "",
      checkpoint,
      proof: incProof,
      scheme: "canonical_json",
    });
    expect(incWrongScheme.ok).toBe(false);
    if (!incWrongScheme.ok) {
      expect(incWrongScheme.error.code).toBe("hash_mismatch");
    }

    const prevCheckpoint = {
      logId: "transparency.tearleads.com/v1/prod",
      treeSize: 3,
      rootHash: await computeTransparencyMerkleRoot(
        leafHashes.slice(0, 3),
        "rfc6962_binary",
      ),
    };
    const consProof = await createTransparencyConsistencyProof(
      leafHashes,
      3,
      "rfc6962_binary",
    );
    const consOk = await verifyTransparencyConsistencyProof({
      previousCheckpoint: prevCheckpoint,
      checkpoint,
      proof: consProof,
      scheme: "rfc6962_binary",
    });
    expect(consOk.ok).toBe(true);
  });

  test("signRootIdentityPop and verifyRootIdentityPop round-trip and refuse tampering", async () => {
    const signing = generateSigningKeyPair(new Uint8Array(32).fill(0x71));
    const otherSigning = generateSigningKeyPair(new Uint8Array(32).fill(0x72));
    const recovery = generateKemKeyPair(new Uint8Array(64).fill(0x73));
    const domain = "https://tearleads.com";

    const signed = await signRootIdentityPop({
      userId: "user-pop-1",
      identityTrustDomain: domain,
      rootSigningPublicKey: signing.signingPublicKey,
      rootSigningSecretKey: signing.signingPrivateKey,
      rootRecoveryPublicKey: recovery.publicKey,
      signedAt: "2026-12-28T20:00:00.000Z",
    });
    expect(signed.rfc6962LeafHash).toBe(
      await computeRfc6962LeafHash(signed.leafFrameJson),
    );

    const verified = await verifyRootIdentityPop({
      signedJson: signed.signedJson,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: recovery.publicKey,
      expectedIdentityTrustDomain: domain,
      expectedUserId: "user-pop-1",
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.statementHash).toBe(signed.statementHash);
      expect(verified.value.leafFrameJson).toBe(signed.leafFrameJson);
      expect(verified.value.rfc6962LeafHash).toBe(signed.rfc6962LeafHash);
    }

    // Cross-domain replay is refused.
    const crossDomain = await verifyRootIdentityPop({
      signedJson: signed.signedJson,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: recovery.publicKey,
      expectedIdentityTrustDomain: "https://other.example",
      expectedUserId: "user-pop-1",
    });
    expect(crossDomain.ok).toBe(false);
    if (!crossDomain.ok) {
      expect(crossDomain.error.code).toBe("object_mismatch");
    }

    // Wrong recovery public key length is refused.
    const shortRecovery = await verifyRootIdentityPop({
      signedJson: signed.signedJson,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: new Uint8Array(32),
      expectedIdentityTrustDomain: domain,
    });
    expect(shortRecovery.ok).toBe(false);
    if (!shortRecovery.ok) {
      expect(shortRecovery.error.code).toBe("invalid_shape");
    }

    // Mismatched signing keypair refuses during sign.
    let signError: unknown;
    try {
      await signRootIdentityPop({
        userId: "user-pop-1",
        identityTrustDomain: domain,
        rootSigningPublicKey: signing.signingPublicKey,
        rootSigningSecretKey: otherSigning.signingPrivateKey,
        rootRecoveryPublicKey: recovery.publicKey,
        signedAt: "2026-12-28T20:00:00.000Z",
        deterministic: true,
      });
    } catch (error) {
      signError = error;
    }
    expect(signError).toBeInstanceOf(KeyingVerificationError);
    if (signError instanceof KeyingVerificationError) {
      expect(signError.code).toBe("signature_mismatch");
    }
  });

  test("signTransparencyCheckpoint, verifyTransparencyCheckpoint, and parseC2spCosignatureLine round-trip", async () => {
    const logSigning = generateSigningKeyPair(new Uint8Array(32).fill(0x74));
    const logEdSeed = new Uint8Array(32).fill(0x61);
    const logEd = ed25519KeyFromSeed(logEdSeed);
    const logRoot = "aa".repeat(32);
    const mapRoot = "bb".repeat(32);

    const logId = "transparency.tearleads.com/v1/prod";
    const signed = await signTransparencyCheckpoint({
      logId,
      treeSize: 19,
      logRoot,
      mapRoot,
      issuedAt: "2026-12-28T20:00:00.000Z",
      logMlDsa87PublicKey: logSigning.signingPublicKey,
      logMlDsa87SecretKey: logSigning.signingPrivateKey,
      c2spEd25519Seed: logEdSeed,
    });
    const expectedLogKeyId = createHash("sha256")
      .update(`${logId}\n`)
      .update(Uint8Array.of(0x01))
      .update(logEd.publicKey)
      .digest()
      .subarray(0, 4);
    const expectedLogSig = nodeSign(
      null,
      Buffer.from(signed.c2spNoteBody),
      logEd.privateKey,
    );
    expect(signed.c2spSignedNote).toBe(
      `${signed.c2spNoteBody}\n\u2014 ${logId} ${Buffer.concat([expectedLogKeyId, expectedLogSig]).toString("base64")}\n`,
    );

    const verified = await verifyTransparencyCheckpoint({
      checkpointJson: signed.checkpointJson,
      logMlDsa87PublicKey: logSigning.signingPublicKey,
      c2spEd25519PublicKey: logEd.publicKey,
      expectedLogId: logId,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.logId).toBe("transparency.tearleads.com/v1/prod");
      expect(verified.value.treeSize).toBe(19);
      expect(verified.value.logRoot).toBe(logRoot);
      expect(verified.value.mapRoot).toBe(mapRoot);
      expect(verified.value.c2spNoteBody).toBe(signed.c2spNoteBody);
    }

    // Cross-log checkpoint replay refuses with object_mismatch when expectedLogId differs.
    const wrongLog = await verifyTransparencyCheckpoint({
      checkpointJson: signed.checkpointJson,
      logMlDsa87PublicKey: logSigning.signingPublicKey,
      c2spEd25519PublicKey: logEd.publicKey,
      expectedLogId: "transparency.tearleads.com/v1/staging",
    });
    expect(wrongLog.ok).toBe(false);
    if (!wrongLog.ok) {
      expect(wrongLog.error.code).toBe("object_mismatch");
    }

    // Wrong C2SP public key refuses with signature_mismatch.
    const wrongEd = ed25519KeyFromSeed(new Uint8Array(32).fill(0x62));
    const badEd = await verifyTransparencyCheckpoint({
      checkpointJson: signed.checkpointJson,
      logMlDsa87PublicKey: logSigning.signingPublicKey,
      c2spEd25519PublicKey: wrongEd.publicKey,
    });
    expect(badEd.ok).toBe(false);
    if (!badEd.ok) {
      expect(badEd.error.code).toBe("signature_mismatch");
    }

    // Witness C2SP cosignature/v1 line signed independently with node:crypto.
    const witSeed = new Uint8Array(32).fill(0x63);
    const wit = ed25519KeyFromSeed(witSeed);
    const witName = "w1.tearleads.com/v1";
    const ts = 1_767_000_000;
    const payload = `cosignature/v1\ntime ${ts}\n${signed.c2spNoteBody}`;
    const sig = new Uint8Array(
      nodeSign(null, Buffer.from(payload), wit.privateKey),
    );
    const keyId = new Uint8Array(
      createHash("sha256")
        .update(`${witName}\n`)
        .update(Uint8Array.of(0x04))
        .update(wit.publicKey)
        .digest()
        .subarray(0, 4),
    );
    const tsBuf = Buffer.alloc(8);
    tsBuf.writeBigUInt64BE(BigInt(ts));
    const line = `\u2014 ${witName} ${Buffer.concat([keyId, tsBuf, sig]).toString("base64")}\n`;

    const parseOnly = await parseC2spCosignatureLine(line);
    expect(parseOnly.ok).toBe(true);
    if (parseOnly.ok) {
      expect(parseOnly.value.witnessId).toBe(witName);
      expect(parseOnly.value.timestampUnixSeconds).toBe(ts);
    }

    const verifiedCosig = await verifyC2spCosignatureLine({
      line,
      noteBody: signed.c2spNoteBody,
      expectedWitnessId: witName,
      witnessEd25519PublicKey: wit.publicKey,
    });
    expect(verifiedCosig.ok).toBe(true);
    if (verifiedCosig.ok) {
      expect(verifiedCosig.value.witnessId).toBe(witName);
      expect(verifiedCosig.value.keyIdHex).toBe(
        Buffer.from(keyId).toString("hex"),
      );
      expect(verifiedCosig.value.signature).toEqual(sig);
    }

    // Relabeling a valid cosignature with another witness name & recomputed key ID is refused.
    const spoofName = "spoof.tearleads.com/v1";
    const spoofKeyId = new Uint8Array(
      createHash("sha256")
        .update(`${spoofName}\n`)
        .update(Uint8Array.of(0x04))
        .update(wit.publicKey)
        .digest()
        .subarray(0, 4),
    );
    const spoofLine = `\u2014 ${spoofName} ${Buffer.concat([spoofKeyId, tsBuf, sig]).toString("base64")}\n`;
    const relabeled = await verifyC2spCosignatureLine({
      line: spoofLine,
      noteBody: signed.c2spNoteBody,
      expectedWitnessId: witName,
      witnessEd25519PublicKey: wit.publicKey,
    });
    expect(relabeled.ok).toBe(false);
    if (!relabeled.ok) {
      expect(relabeled.error.code).toBe("signer_mismatch");
    }

    // Timestamp above MAX_SAFE_INTEGER refuses cleanly with invalid_shape in Rust.
    const overSafeBuf = Buffer.alloc(8);
    overSafeBuf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    const overSafeLine = `\u2014 ${witName} ${Buffer.concat([keyId, overSafeBuf, sig]).toString("base64")}\n`;
    const overSafe = await parseC2spCosignatureLine(overSafeLine);
    expect(overSafe.ok).toBe(false);
    if (!overSafe.ok) {
      expect(overSafe.error.code).toBe("invalid_shape");
    }

    // Weak (identity point) Ed25519 public key refuses with invalid_shape.
    const weakKey = new Uint8Array(32);
    weakKey[0] = 1;
    const weakResult = await verifyC2spCosignatureLine({
      line,
      noteBody: signed.c2spNoteBody,
      expectedWitnessId: witName,
      witnessEd25519PublicKey: weakKey,
    });
    expect(weakResult.ok).toBe(false);
    if (!weakResult.ok) {
      expect(weakResult.error.code).toBe("invalid_shape");
    }
  });
});
