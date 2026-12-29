import { describe, expect, test } from "bun:test";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { computeAttachmentSlotIdHash } from "./activeLog";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  parseC2spTlogSizeBody,
  parseC2spVkey,
  reconstructC2spSignedNote,
} from "./c2spNote";
import type { CanonicalTransparencyLeaf } from "./leafTypes";
import { prepareCanonicalTransparencyLeaf } from "./leafValidate";
import { createTestEd25519KeyPair } from "./sequencerWitness.testFixtures";

function formatVkey(
  keyName: string,
  sigType: number,
  publicKey: Uint8Array,
  overrideKeyIdHex?: string,
): string {
  const keyIdHex =
    overrideKeyIdHex ??
    Buffer.from(computeC2spKeyId(keyName, sigType, publicKey)).toString("hex");
  const material = Buffer.concat([
    Buffer.from([sigType]),
    Buffer.from(publicKey),
  ]).toString("base64");
  return `${keyName}+${keyIdHex}+${material}`;
}

describe("C2SP vkey, tlog.size, and map-root signed-note parity", () => {
  test("parseC2spVkey refuses malformed formats, mismatched key IDs, unsupported sig types, and non-canonical base64", () => {
    const keyPair = createTestEd25519KeyPair(0x31);
    const validLogVkey = formatVkey(
      "transparency.tearleads.com/v1/test",
      C2SP_ED25519_SIG_TYPE,
      keyPair.publicKey,
    );
    expect(parseC2spVkey(validLogVkey).sigType).toBe(C2SP_ED25519_SIG_TYPE);

    const validWitnessVkey = formatVkey(
      "witness.example/v1",
      C2SP_COSIGNATURE_V1_SIG_TYPE,
      keyPair.publicKey,
    );
    expect(parseC2spVkey(validWitnessVkey).sigType).toBe(
      C2SP_COSIGNATURE_V1_SIG_TYPE,
    );

    const canonicalMaterial = Buffer.concat([
      Buffer.from([C2SP_COSIGNATURE_V1_SIG_TYPE]),
      Buffer.from(keyPair.publicKey),
    ]).toString("base64");
    const validKeyIdHex = Buffer.from(
      computeC2spKeyId(
        "witness.example/v1",
        C2SP_COSIGNATURE_V1_SIG_TYPE,
        keyPair.publicKey,
      ),
    ).toString("hex");
    const invalidVkeys: ReadonlyArray<readonly [string, string]> = [
      [
        formatVkey(
          "witness.example/v1",
          C2SP_COSIGNATURE_V1_SIG_TYPE,
          keyPair.publicKey,
          "deadbeef",
        ),
        "key ID does not match",
      ],
      [
        formatVkey("witness.example/v1", 0x09, keyPair.publicKey),
        "0x01 or 0x04",
      ],
      [`witness.example/v1+${validKeyIdHex}+${canonicalMaterial} `, "base64"],
      [
        `witness.example/v1+${validKeyIdHex}+${canonicalMaterial.slice(0, -2)}==`,
        "base64",
      ],
      ["missing-plus", "vkey"],
      [`bad name+${validKeyIdHex}+AAAA`, "vkey name is invalid"],
    ];
    for (const [badVkey, expectedMessage] of invalidVkeys) {
      expect(() => parseC2spVkey(badVkey)).toThrow(expectedMessage);
    }
  });

  test("parseC2spTlogSizeBody rejects non-canonical, malformed, and unsafe integer sizes", () => {
    expect(parseC2spTlogSizeBody("0\n")).toBe(0);
    expect(parseC2spTlogSizeBody("42\n")).toBe(42);
    expect(parseC2spTlogSizeBody("42")).toBe(42);
    const invalidBodies: ReadonlyArray<readonly [string, string]> = [
      ["", "text/x.tlog.size"],
      ["42\n\n", "text/x.tlog.size"],
      ["01\n", "text/x.tlog.size"],
      ["-1\n", "text/x.tlog.size"],
      ["12abc\n", "text/x.tlog.size"],
      [`${BigInt(Number.MAX_SAFE_INTEGER) + 1n}\n`, "safe integer"],
    ];
    for (const [body, expectedMessage] of invalidBodies) {
      expect(() => parseC2spTlogSizeBody(body)).toThrow(expectedMessage);
    }
  });

  test("reconstructC2spSignedNote matches Rust signTransparencyCheckpoint byte-for-byte with non-null mapRoot", async () => {
    const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x49));
    const ed25519 = createTestEd25519KeyPair(0x59);
    const logId = "transparency.tearleads.com/v1/test/map-root";
    const c2spLogVkey = formatVkey(
      logId,
      C2SP_ED25519_SIG_TYPE,
      ed25519.publicKey,
    );
    const logRoot = "11".repeat(32);
    const mapRoot = "22".repeat(32);

    const rustSigned = await signTransparencyCheckpoint({
      c2spEd25519Seed: ed25519.seed,
      issuedAt: "2026-12-29T12:00:00.000Z",
      logId,
      logMlDsa87PublicKey: mlDsa.signingPublicKey,
      logMlDsa87SecretKey: mlDsa.signingPrivateKey,
      logRoot,
      mapRoot,
      treeSize: 17,
    });
    const parsedCheckpoint = TransparencyCheckpointResponseSchema.parse(
      JSON.parse(rustSigned.checkpointJson),
    );
    const reconstructed = reconstructC2spSignedNote(
      parsedCheckpoint,
      c2spLogVkey,
    );
    expect(reconstructed.noteBody).toBe(rustSigned.c2spNoteBody);
    expect(reconstructed.noteBody).toContain(`\nmap-root ${mapRoot}\n`);
    expect(reconstructed.signedNote).toBe(rustSigned.c2spSignedNote ?? "");
  });

  test("matches all 8 pinned Rust tearleads-core KAT leaf hashes and attachment slotIdHash byte-for-byte", async () => {
    const slotIdHash = computeAttachmentSlotIdHash(
      "org-1",
      "doc-1",
      "cover:primary/v1",
    );
    expect(slotIdHash).toBe(
      "22534304d3bae36a33caa5eace61e2ab0e30f861d0f1275910e2208aa8296739",
    );
    const hex64 = (ch: string) => ch.repeat(64);
    const vectors: ReadonlyArray<
      readonly [string, string, CanonicalTransparencyLeaf]
    > = [
      [
        "161ebc2e30a7d3944064bd90ef57ea500e81875b9563b5587e266dd8e9491ae5",
        "user:user-1",
        {
          identityBundleFingerprint: hex64("3"),
          leafKind: "root_identity_pop",
          rootRecoveryKeyFingerprint: hex64("2"),
          rootSigningKeyFingerprint: hex64("1"),
          statementHash: hex64("4"),
          userId: "user-1",
        },
      ],
      [
        "495284ae5f14a6039eab141df957eb207934165f8afda1782706d1ac0c534873",
        "device-chain:user-1",
        {
          deviceStateVersion: 1,
          keyEpoch: 1,
          leafKind: "user_device_state_head",
          prevHash: null,
          stateHash: hex64("5"),
          userEncryptionKeyFingerprint: hex64("6"),
          userId: "user-1",
        },
      ],
      [
        "57f72990c323af7e64b1c924d80940cc9d42915c0fc56c471872925c17ef1365",
        "principal:organization:org-1:org-1",
        {
          keyEpoch: 1,
          keyFingerprint: hex64("8"),
          leafKind: "principal_policy_head",
          organizationId: "org-1",
          policyVersion: 1,
          prevHash: null,
          principalId: "org-1",
          principalType: "organization",
          stateHash: hex64("7"),
        },
      ],
      [
        "8e8322285be12ddff8fe2215847a45fbc0a05fe16e380c7bd934a5c1f78bc33b",
        "manifest:document:org-1:doc-1",
        {
          epoch: 1,
          leafKind: "access_manifest_head",
          manifestHash: hex64("9"),
          objectId: "doc-1",
          objectKind: "document",
          organizationId: "org-1",
          prevHash: null,
        },
      ],
      [
        "50ad4329c7ef84532fcb87501d9b28df1b4c7694837375869b3758a36612be5c",
        "dek:org-1:doc-1",
        {
          bundleHash: hex64("a"),
          contentKeyCommitment: hex64("b"),
          contentKeyEpoch: 1,
          documentId: "doc-1",
          leafKind: "document_content_key_bundle",
          linkSetManifestHash: hex64("9"),
          organizationId: "org-1",
          prevHash: null,
        },
      ],
      [
        "c96b2f2dae9cd54005448a9085d932da926089744a7d09d18e1584561d577bab",
        `attachment-slot:org-1:doc-1:${slotIdHash}`,
        {
          bindingId: "bind-1",
          blobId: "blob-1",
          documentId: "doc-1",
          documentManifestHash: hex64("9"),
          eventHash: hex64("c"),
          eventType: "attachment.bind",
          leafKind: "attachment_binding_event",
          organizationId: "org-1",
          prevHash: null,
          previousBindingId: null,
          slotIdHash,
        },
      ],
      [
        "eb021a81b06ce8e9342b83dc4453b91f73b07127932bf92988fb3aef39b36677",
        "manifest:document:org-1:doc-1",
        {
          eventHash: hex64("d"),
          leafKind: "purge_proof",
          objectId: "doc-1",
          objectKind: "document",
          organizationId: "org-1",
          prevHash: hex64("9"),
          sourceContainerId: "container-1",
        },
      ],
      [
        "bcbc688a2a826be4ee702b44265c1ea285940f44b18958dd75550006934fce9e",
        "content:org-1:doc-1",
        {
          committedVersionVectorHash: hex64("f"),
          documentId: "doc-1",
          leafKind: "document_content_head",
          organizationId: "org-1",
          prevHash: null,
          sequence: 1,
          writeHeaderHash: hex64("e"),
        },
      ],
    ];

    for (const [expectedHash, expectedObjectKey, leaf] of vectors) {
      const prepared = await prepareCanonicalTransparencyLeaf(leaf);
      expect(prepared.objectKey).toBe(expectedObjectKey);
      expect(prepared.leafHash).toBe(expectedHash);
    }
  });
});
