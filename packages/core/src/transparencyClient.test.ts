import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { loadLocalWasmTransport } from "./bunLoader";
import type {
  VerifyConsistencyProofResponse,
  VerifyInclusionProofResponse,
} from "./generated/tearleads/core/v1/transparency_pb";
import {
  createPqcClient,
  createTransparencyClient,
  ErrorCode,
  KeyingVerificationCode,
  type PqcServiceClient,
  TearleadsCoreError,
  TransparencyHashScheme,
  TransparencyRefusalCode,
  type TransparencyServiceClient,
} from "./index";

const DIGEST_BYTES = 32;
const LOG_ID = "binding-test-log";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function sha256(text: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(text).digest());
}

/** The node hash from its definition: SHA-256 over the canonical JSON frame. */
function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(
    JSON.stringify({
      domain: "tearleads.keying.transparency-node",
      payload: { leftHash: hex(left), rightHash: hex(right), version: 1 },
    }),
  );
}

const EMPTY_TREE_HASH = sha256(
  JSON.stringify({
    domain: "tearleads.keying.transparency-empty-tree",
    payload: { version: 1 },
  }),
);

function pack(digests: readonly Uint8Array[]): Uint8Array {
  const packed = new Uint8Array(digests.length * DIGEST_BYTES);
  digests.forEach((digest, index) => {
    packed.set(digest, index * DIGEST_BYTES);
  });
  return packed;
}

function leaf(index: number): Uint8Array {
  return sha256(`binding-test-leaf-${index}`);
}

/** The code a verification refused with, or undefined when it did not refuse. */
function refusalCode(
  outcome:
    | VerifyInclusionProofResponse["outcome"]
    | VerifyConsistencyProofResponse["outcome"],
): TransparencyRefusalCode | undefined {
  return outcome.case === "refusal" ? outcome.value.code : undefined;
}

function invalidArgument(run: () => unknown, message: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TearleadsCoreError);
  if (!(caught instanceof TearleadsCoreError)) return;
  expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
  expect(caught.message).toContain(message);
}

describe("Hardened TransparencyServiceClient over Rust WASM", () => {
  let transparency: TransparencyServiceClient;
  let pqc: PqcServiceClient;
  // The seven-leaf tree, built by hand from the node hash.
  const [l0, l1, l2, l3] = [leaf(0), leaf(1), leaf(2), leaf(3)];
  const [l4, l5, l6] = [leaf(4), leaf(5), leaf(6)];
  const leaves = [l0, l1, l2, l3, l4, l5, l6];
  const leftFour = nodeHash(nodeHash(l0, l1), nodeHash(l2, l3));
  const root = nodeHash(leftFour, nodeHash(nodeHash(l4, l5), l6));
  const checkpoint = { logId: LOG_ID, treeSize: 7n, rootHash: root };

  beforeAll(async () => {
    const transport = await loadLocalWasmTransport();
    transparency = createTransparencyClient(transport);
    pqc = createPqcClient(transport);
  });

  test("node, empty-tree, and root hashes are SHA-256 over the canonical frames", () => {
    expect(
      hex(
        transparency.merkleNodeHash({ leftHash: l0, rightHash: l1 }).nodeHash,
      ),
    ).toBe(hex(nodeHash(l0, l1)));
    expect(hex(transparency.merkleRoot().rootHash)).toBe(hex(EMPTY_TREE_HASH));
    expect(hex(transparency.merkleRoot({ leafHashes: l0 }).rootHash)).toBe(
      hex(l0),
    );
    expect(
      hex(transparency.merkleRoot({ leafHashes: pack(leaves) }).rootHash),
    ).toBe(hex(root));
  });

  test("an inclusion proof is generated and verified, and a refusal is answered in band", () => {
    const { outcome } = transparency.createInclusionProof({
      leafHashes: pack(leaves),
      leafIndex: 5n,
    });
    expect(outcome.case).toBe("auditPath");
    if (outcome.case !== "auditPath") return;
    expect(hex(outcome.value)).toBe(hex(pack([l4, l6, leftFour])));

    const proof = { treeSize: 7n, leafIndex: 5n, auditPath: outcome.value };
    const accepted = transparency.verifyInclusionProof({
      leafHash: l5,
      checkpoint,
      proof,
    });
    expect(accepted.outcome.case).toBe("accepted");

    const refused = transparency.verifyInclusionProof({
      leafHash: l4,
      checkpoint,
      proof,
    }).outcome;
    expect(refused.case).toBe("refusal");
    if (refused.case !== "refusal") return;
    expect(refused.value.code).toBe(TransparencyRefusalCode.HASH_MISMATCH);
    expect(refused.value.message).toBe(
      "transparency inclusion proof root does not match tree head",
    );

    const outside = transparency.createInclusionProof({
      leafHashes: pack(leaves),
      leafIndex: 7n,
    }).outcome;
    expect(outside.case).toBe("refusal");
    if (outside.case !== "refusal") return;
    expect(outside.value.code).toBe(TransparencyRefusalCode.INVALID_SHAPE);
    expect(outside.value.message).toBe(
      "transparency inclusion proof leafIndex is out of bounds",
    );
  });

  test("a consistency proof is generated and verified, and a refusal is answered in band", () => {
    const { outcome } = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 4n,
    });
    expect(outcome.case).toBe("nodeHashes");
    if (outcome.case !== "nodeHashes") return;
    expect(hex(outcome.value)).toBe(hex(nodeHash(nodeHash(l4, l5), l6)));

    const previousCheckpoint = {
      logId: LOG_ID,
      treeSize: 4n,
      rootHash: leftFour,
    };
    const proof = {
      previousTreeSize: 4n,
      treeSize: 7n,
      nodeHashes: outcome.value,
    };
    const accepted = transparency.verifyConsistencyProof({
      previousCheckpoint,
      checkpoint,
      proof,
    });
    expect(accepted.outcome.case).toBe("accepted");

    const refused = transparency.verifyConsistencyProof({
      previousCheckpoint: { ...previousCheckpoint, logId: "another-log" },
      checkpoint,
      proof,
    }).outcome;
    expect(refused.case).toBe("refusal");
    expect(refusalCode(refused)).toBe(TransparencyRefusalCode.OBJECT_MISMATCH);

    // A proof with no nodes is still a proof, not a missing outcome.
    const whole = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 7n,
    }).outcome;
    expect(whole.case).toBe("nodeHashes");
    expect(whole.value).toEqual(new Uint8Array());

    const beyond = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 8n,
    }).outcome;
    expect(beyond.case).toBe("refusal");
  });

  test("tree sizes cross as whole 64-bit integers", () => {
    const largest = 2n ** 64n - 1n;
    const head = { logId: LOG_ID, treeSize: largest, rootHash: root };
    // Leaf 0 of the largest tree sits under 64 splits.
    const verify = (nodes: number) =>
      transparency.verifyInclusionProof({
        leafHash: l0,
        checkpoint: head,
        proof: {
          treeSize: largest,
          leafIndex: 0n,
          auditPath: new Uint8Array(nodes * DIGEST_BYTES),
        },
      }).outcome;
    expect(refusalCode(verify(63))).toBe(
      TransparencyRefusalCode.MISSING_DEPENDENCY,
    );
    expect(refusalCode(verify(64))).toBe(TransparencyRefusalCode.HASH_MISMATCH);
    expect(refusalCode(verify(65))).toBe(TransparencyRefusalCode.INVALID_SHAPE);

    // The empty tree is a prefix of every tree.
    const fromEmpty = transparency.verifyConsistencyProof({
      previousCheckpoint: {
        logId: LOG_ID,
        treeSize: 0n,
        rootHash: EMPTY_TREE_HASH,
      },
      checkpoint: head,
      proof: { previousTreeSize: 0n, treeSize: largest },
    });
    expect(fromEmpty.outcome.case).toBe("accepted");

    const oneOff = transparency.verifyInclusionProof({
      leafHash: l0,
      checkpoint: head,
      proof: { treeSize: largest - 1n, leafIndex: 0n },
    });
    expect(refusalCode(oneOff.outcome)).toBe(
      TransparencyRefusalCode.OBJECT_MISMATCH,
    );
  });

  test("a malformed request is an invalid argument, never a verdict", () => {
    invalidArgument(
      () => transparency.merkleRoot({ leafHashes: new Uint8Array(33) }),
      "leaf_hashes must be a whole number of 32-byte digests",
    );
    invalidArgument(
      () => transparency.merkleNodeHash({ leftHash: l0 }),
      "right_hash must be a 32-byte digest",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof(),
      "leaf_hash must be a 32-byte digest",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof({ leafHash: l0 }),
      "checkpoint is required",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof({ leafHash: l0, checkpoint }),
      "proof is required",
    );
    invalidArgument(
      () => transparency.verifyConsistencyProof({ checkpoint }),
      "previous_checkpoint is required",
    );
  });

  test("a proof crosses with at most one node past the longest", () => {
    invalidArgument(
      () =>
        transparency.verifyInclusionProof({
          leafHash: l0,
          checkpoint,
          proof: {
            treeSize: 7n,
            leafIndex: 0n,
            auditPath: new Uint8Array(66 * DIGEST_BYTES),
          },
        }),
      "proof.audit_path must hold at most 65 digests",
    );
    invalidArgument(
      () =>
        transparency.verifyConsistencyProof({
          previousCheckpoint: { ...checkpoint, treeSize: 4n },
          checkpoint,
          proof: {
            previousTreeSize: 4n,
            treeSize: 7n,
            nodeHashes: new Uint8Array(67 * DIGEST_BYTES),
          },
        }),
      "proof.node_hashes must hold at most 66 digests",
    );
  });

  test("RFC 6962 binary leaf, node, root, and proof RPCs match node:crypto SHA-256", () => {
    const rawLeaves = ["leaf-a", "leaf-b", "leaf-c"].map((s) =>
      new TextEncoder().encode(s),
    );
    const rfcLeaf = (bytes: Uint8Array) =>
      new Uint8Array(
        createHash("sha256").update(Uint8Array.of(0x00)).update(bytes).digest(),
      );
    const rfcNode = (left: Uint8Array, right: Uint8Array) =>
      new Uint8Array(
        createHash("sha256")
          .update(Uint8Array.of(0x01))
          .update(left)
          .update(right)
          .digest(),
      );

    const hashed = rawLeaves.map((bytes) => {
      const got = transparency.rfc6962LeafHash({ leafBytes: bytes }).leafHash;
      expect(hex(got)).toBe(hex(rfcLeaf(bytes)));
      return got;
    });
    const [h0, h1, h2] = hashed;
    if (!h0 || !h1 || !h2) throw new Error("expected 3 leaves");
    const expectedRoot = rfcNode(rfcNode(h0, h1), h2);

    const gotRoot = transparency.merkleRoot({
      leafHashes: pack(hashed),
      scheme: TransparencyHashScheme.RFC6962_BINARY,
    }).rootHash;
    expect(hex(gotRoot)).toBe(hex(expectedRoot));

    const inc = transparency.createInclusionProof({
      leafHashes: pack(hashed),
      leafIndex: 1n,
      scheme: TransparencyHashScheme.RFC6962_BINARY,
    }).outcome;
    expect(inc.case).toBe("auditPath");
    if (inc.case !== "auditPath") return;
    const head = { logId: LOG_ID, treeSize: 3n, rootHash: gotRoot };
    const verified = transparency.verifyInclusionProof({
      leafHash: h1,
      checkpoint: head,
      proof: { treeSize: 3n, leafIndex: 1n, auditPath: inc.value },
      scheme: TransparencyHashScheme.RFC6962_BINARY,
    });
    expect(verified.outcome.case).toBe("accepted");
  });

  test("root_identity_pop and C2SP checkpoint/cosignature RPCs work with hedged CSPRNG defaults", () => {
    const signKeys = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x21) });
    const recoveryKeys = pqc.mlKem1024Keygen({
      seed: new Uint8Array(64).fill(0x22),
    });

    // Default hedged signing supplies host CSPRNG randomness automatically.
    const hedged = transparency.signRootIdentityPop({
      userId: "user-wasm-1",
      identityTrustDomain: "https://tearleads.com",
      rootSigningPublicKey: signKeys.publicKey,
      rootSigningSecretKey: signKeys.secretKey,
      rootRecoveryPublicKey: recoveryKeys.publicKey,
      signedAt: "2026-12-28T20:00:00.000Z",
    });
    expect(hedged.outcome.case).toBe("signed");
    if (hedged.outcome.case !== "signed") return;

    const verifiedPop = transparency.verifyRootIdentityPop({
      signedJson: hedged.outcome.value.signedJson,
      rootSigningPublicKey: signKeys.publicKey,
      rootRecoveryPublicKey: recoveryKeys.publicKey,
      expectedIdentityTrustDomain: "https://tearleads.com",
      expectedUserId: "user-wasm-1",
    });
    expect(verifiedPop.outcome.case).toBe("verified");
    if (verifiedPop.outcome.case !== "verified") return;
    expect(verifiedPop.outcome.value.statementHash).toBe(
      hedged.outcome.value.statementHash,
    );

    const wrongDomain = transparency.verifyRootIdentityPop({
      signedJson: hedged.outcome.value.signedJson,
      rootSigningPublicKey: signKeys.publicKey,
      rootRecoveryPublicKey: recoveryKeys.publicKey,
      expectedIdentityTrustDomain: "https://evil.example",
    });
    expect(wrongDomain.outcome.case).toBe("refusal");
    if (wrongDomain.outcome.case === "refusal") {
      expect(wrongDomain.outcome.value.code).toBe(
        KeyingVerificationCode.OBJECT_MISMATCH,
      );
    }

    // Dual-signed checkpoint + independent node:crypto Ed25519 cosignature verification.
    const makeEdKey = () => {
      const pair = generateKeyPairSync("ed25519");
      const jwk = pair.privateKey.export({ format: "jwk" }) as {
        d: string;
        x: string;
      };
      return {
        privateKey: pair.privateKey,
        seed: new Uint8Array(Buffer.from(jwk.d, "base64url")),
        publicKey: new Uint8Array(Buffer.from(jwk.x, "base64url")),
      };
    };
    const logEd = makeEdKey();
    const witEd = makeEdKey();

    const logId = "transparency.tearleads.com/v1/prod";
    const signedCp = transparency.signTransparencyCheckpoint({
      logId,
      treeSize: 5n,
      logRoot: new Uint8Array(32).fill(0xab),
      issuedAt: "2026-12-28T20:00:00.000Z",
      logMlDsa87PublicKey: signKeys.publicKey,
      logMlDsa87SecretKey: signKeys.secretKey,
      c2spEd25519Seed: logEd.seed,
    });
    expect(signedCp.outcome.case).toBe("signed");
    if (signedCp.outcome.case !== "signed") return;
    const expectedNoteKeyId = createHash("sha256")
      .update(Buffer.concat([Buffer.from(`${logId}\n\x01`), logEd.publicKey]))
      .digest()
      .subarray(0, 4);
    const expectedNoteSig = nodeSign(
      null,
      Buffer.from(signedCp.outcome.value.c2spNoteBody),
      logEd.privateKey,
    );
    expect(signedCp.outcome.value.c2spSignedNote).toBe(
      `${signedCp.outcome.value.c2spNoteBody}\n\u2014 ${logId} ${Buffer.concat([expectedNoteKeyId, expectedNoteSig]).toString("base64")}\n`,
    );

    const verifiedCp = transparency.verifyTransparencyCheckpoint({
      checkpointJson: signedCp.outcome.value.checkpointJson,
      logMlDsa87PublicKey: signKeys.publicKey,
      c2spEd25519PublicKey: logEd.publicKey,
    });
    expect(verifiedCp.outcome.case).toBe("verified");

    const witName = "w1.tearleads.com/v1";
    const ts = 1_767_000_000n;
    const body = signedCp.outcome.value.c2spNoteBody;
    const sig = nodeSign(
      null,
      Buffer.from(`cosignature/v1\ntime ${ts}\n${body}`),
      witEd.privateKey,
    );
    const keyId = createHash("sha256")
      .update(Buffer.concat([Buffer.from(`${witName}\n\x04`), witEd.publicKey]))
      .digest()
      .subarray(0, 4);
    const rawCosig = Buffer.alloc(4 + 8 + 64);
    keyId.copy(rawCosig, 0);
    rawCosig.writeBigUInt64BE(ts, 4);
    sig.copy(rawCosig, 12);
    const line = `\u2014 ${witName} ${rawCosig.toString("base64")}\n`;

    const parsedCosig = transparency.parseC2spCosignatureLine({
      line,
      noteBody: body,
      witnessEd25519PublicKey: witEd.publicKey,
      expectedWitnessId: witName,
    });
    expect(parsedCosig.outcome.case).toBe("cosignature");
    if (parsedCosig.outcome.case !== "cosignature") return;
    expect(parsedCosig.outcome.value.witnessId).toBe(witName);
    expect(parsedCosig.outcome.value.timestampUnixSeconds).toBe(ts);

    // Relabeling a valid cosignature line under another witness name is refused.
    const spoofName = "spoof.tearleads.com/v1";
    const spoofKeyId = createHash("sha256")
      .update(
        Buffer.concat([Buffer.from(`${spoofName}\n\x04`), witEd.publicKey]),
      )
      .digest()
      .subarray(0, 4);
    const spoofRaw = Buffer.from(rawCosig);
    spoofKeyId.copy(spoofRaw, 0);
    const relabeled = transparency.parseC2spCosignatureLine({
      line: `\u2014 ${spoofName} ${spoofRaw.toString("base64")}\n`,
      noteBody: body,
      witnessEd25519PublicKey: witEd.publicKey,
      expectedWitnessId: witName,
    });
    expect(relabeled.outcome.case).toBe("refusal");
    if (relabeled.outcome.case === "refusal") {
      expect(relabeled.outcome.value.code).toBe(
        KeyingVerificationCode.SIGNER_MISMATCH,
      );
    }
  });
});
