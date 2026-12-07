import { expect, test } from "bun:test";
import { deriveDocumentContentKeyArtifactSealKey } from "../keying/documentContentKey/documentContentKeyCommitment";
import {
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  verifyDevicePairingApprovalTag,
} from "../keying/userDeviceState/devicePairing";
import {
  computeUserEncryptionKeyFingerprint,
  deriveUserDeviceDescriptorKey,
  deriveUserDeviceLabelKey,
  deriveUserKeyringSealKey,
} from "../keying/userDeviceState/userKeyEpoch";
import { toFingerprint } from "./fingerprint";
import { bytesToHex } from "./hex";
import { createIncrementalSha256 } from "./incrementalSha256";
import { hkdfSha256, hmacSha256, sha256Hex } from "./seedDerivation";

// These values were produced by @noble/hashes 2.4.0 and WebCrypto before
// SHA-256, HMAC-SHA256, and HKDF-SHA256 moved onto the Rust core. Stored keys,
// commitments, and fingerprints depend on every one of them staying the same.

function patternBytes(length: number, multiplier = 31, offset = 7): Uint8Array {
  return new Uint8Array(length).map(
    (_, index) => (index * multiplier + offset) & 0xff,
  );
}

test("SHA-256 digests and fingerprints are unchanged", async () => {
  expect(sha256Hex("tearleads continuity seed")).toBe(
    "4ab3bcab0a0c168917583b414dd7249a925f2f382eeb9823c0ca080ad96df333",
  );
  expect(sha256Hex(new Uint8Array([0, 1, 2, 3, 254, 255]))).toBe(
    "7ea646958715ed687aa9ac2f5d785feb1a93411f4f25fdd6c7fcc6ab07fdf0e3",
  );
  // Longer than one RPC slice, so it crosses to the core as a stream.
  expect(sha256Hex(patternBytes(1024 * 1024 + 17, 5, 9))).toBe(
    "af0f369c16d607a7a90aa8129d722867ace06883d6a334b620e419dc3fd8b2e7",
  );
  expect(await toFingerprint(patternBytes(1568, 29, 11))).toBe(
    "14a4012bcb5468f1e7b5d182e2c0e92b175162e095fc3c3d29c084bc073f2904",
  );

  const data = patternBytes(200_000);
  const hash = createIncrementalSha256();
  for (let offset = 0; offset < data.byteLength; offset += 4096) {
    hash.update(data.subarray(offset, offset + 4096));
  }
  expect(bytesToHex(hash.digest())).toBe(
    "8f9d1bf454d63cd9fc6edbe8f3f2331cc1f9b195c7ec90533717bf243ae966c7",
  );
});

test("HMAC-SHA256 and HKDF-SHA256 outputs are unchanged", () => {
  const key = new Uint8Array(32).fill(0x42);
  expect(
    bytesToHex(hmacSha256(key, "tearleads.continuity/root-1/folder/Family")),
  ).toBe("ef84d558a9ab1eb0f10b7ef1c488604343e2bdd690d9b459f7e7d3fe3d7aa074");
  expect(bytesToHex(hmacSha256(key, new Uint8Array([9, 8, 7])))).toBe(
    "73894731ac83485aad3aa80370efb89690a4035329cd2855df5f124760fb74e4",
  );
  expect(
    bytesToHex(
      hkdfSha256(
        patternBytes(32, 7, 0),
        "tearleads.continuity/member-recovery-key/v1",
        "contact-rosa-reyes",
        32,
      ),
    ),
  ).toBe("eb03773624f04e91ce9593c5b00ed7901e8f8af2c7957eb50d6574e8ef72eaa9");
});

test("HKDF-SHA256 keeps its length bounds", () => {
  const key = patternBytes(32);
  expect(hkdfSha256(key, "salt", "info", 0)).toHaveLength(0);
  expect(hkdfSha256(key, "salt", "info", 255 * 32)).toHaveLength(8160);
  expect(() => hkdfSha256(key, "salt", "info", 255 * 32 + 1)).toThrow();
  expect(() => hkdfSha256(key, "salt", "info", -1)).toThrow();
  expect(() => hkdfSha256(key, "salt", "info", 1.5)).toThrow();
  // An empty salt is the RFC 5869 default of 32 zero bytes.
  expect(bytesToHex(hkdfSha256(key, "", "info", 32))).toBe(
    bytesToHex(hkdfSha256(key, new Uint8Array(32), "info", 32)),
  );
});

test("user key epoch derivations are unchanged", async () => {
  const secret = patternBytes(32, 13, 1);
  expect(bytesToHex(deriveUserKeyringSealKey(secret))).toBe(
    "e827f2e7f971a3dc32f558186ce26a32d86c16b6b96652a291d401768901040e",
  );
  expect(bytesToHex(deriveUserDeviceLabelKey(secret))).toBe(
    "33653c00a7a8baab8888233bdbaa7c6fb25fc498f95f322929e595eb25a9e2d8",
  );
  expect(bytesToHex(deriveUserDeviceDescriptorKey(secret))).toBe(
    "db96a70646b9d6b0cdd474fc92891be75bb7e3d0a91fc8d31d87abe559280272",
  );
  // The ML-KEM-1024 seed is 64 derived bytes; the public key pins all of them.
  expect(await computeUserEncryptionKeyFingerprint(secret)).toBe(
    "6150272aa442c6676823edf51addd67a82ddfa2335e4adbb17a5e9baaf54f123",
  );
});

test("document content-key seal keys are unchanged", () => {
  const contentKey = patternBytes(32, 17, 3);
  const input = { contentKey, contentKeyEpoch: 3, documentId: "doc-1" };
  expect(
    bytesToHex(
      deriveDocumentContentKeyArtifactSealKey({ ...input, purpose: "keyring" }),
    ),
  ).toBe("a013be7dd7111df677c2f19b48b2f91f09522fb39a143e825cfd78c68504762d");
  expect(
    bytesToHex(
      deriveDocumentContentKeyArtifactSealKey({
        ...input,
        purpose: "predecessor-bridge",
      }),
    ),
  ).toBe("88aa4b1c6ad7ade6083b0ee9c8a36e55dbea30e12ec355e8c1ff84530d87b8d1");
});

test("device pairing commitments and approval tags are unchanged", () => {
  expect(
    computeDevicePairingCommitment({
      pairingId: "aa".repeat(16),
      deviceId: "device-1",
      signingPublicKey: "c2ln",
      encapsulationPublicKey: "a2Vt",
    }),
  ).toBe("b001f209c3a216d144306f09aa12fe56caf4d4512b4bda05aa603bc10dba20b7");

  const approval = {
    pairingId: "aa".repeat(16),
    userId: "user-1",
    rootSigningPublicKey: "cm9vdA",
    rootRecoveryPublicKey: "cmVjb3Zlcnk",
    headStateHash: "bb".repeat(32),
    pairingNonceHex: "000102030405060708090a0b0c0d0e0f",
  };
  const approvalTag =
    "b74a221d3b5dc4910e01029cffb9083676be4b0e66d3d2b1948182f758cee377";
  expect(computeDevicePairingApprovalTag(approval)).toBe(approvalTag);
  expect(verifyDevicePairingApprovalTag({ ...approval, approvalTag })).toBe(
    true,
  );
  expect(
    verifyDevicePairingApprovalTag({
      ...approval,
      approvalTag: `c${approvalTag.slice(1)}`,
    }),
  ).toBe(false);
});
