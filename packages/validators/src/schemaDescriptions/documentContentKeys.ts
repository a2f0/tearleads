import { describeSchema } from "../jsonSchemaAnnotations";
import {
  DocumentDekLogEpochResponseSchema,
  DocumentDekLogResponseSchema,
} from "../response";
import {
  DocumentContentKeyKeyringWireRecordSchema,
  DocumentContentKeyPredecessorBridgeWireRecordSchema,
  SignedDocumentContentKeyBundleWireRecordSchema,
} from "../util";

describeSchema(
  DocumentContentKeyPredecessorBridgeWireRecordSchema,
  "AES-256-GCM wrap sealing a document's predecessor DEK (epoch - 1) under its successor DEK (epoch).",
  {
    iv: "12-byte AES-GCM IV, base64-encoded.",
    predecessorCommitment:
      "Authoritative content-key commitment of the wrapped predecessor epoch.",
    predecessorEpoch: "Predecessor content-key epoch (successorEpoch - 1).",
    successorCommitment:
      "Content-key commitment of the successor epoch that wraps the predecessor.",
    successorEpoch: "Successor content-key epoch (>= 2).",
    wrappedKey: "48-byte AES-GCM ciphertext + tag, base64-encoded.",
    wrappingSuite:
      "Bridge wrapping suite (`tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek`).",
  },
);

describeSchema(
  DocumentContentKeyKeyringWireRecordSchema,
  "AES-256-GCM sealed keyring containing all predecessor DEKs `1..(contentKeyEpoch - 1)` under the current DEK.",
  {
    contentKeyCommitment:
      "Content-key commitment of the epoch that seals this keyring.",
    contentKeyEpoch: "Content-key epoch (>= 2) whose DEK seals this keyring.",
    iv: "12-byte AES-GCM IV, base64-encoded.",
    sealed:
      "Exact-length AES-GCM ciphertext + tag (`8 + (contentKeyEpoch - 1) * 64 + 16` bytes), base64-encoded.",
    sealingSuite:
      "Keyring sealing suite (`tearleads.document.content-key-keyring.aes-256-gcm-current-dek`).",
  },
);

describeSchema(
  SignedDocumentContentKeyBundleWireRecordSchema,
  "ML-DSA-87 writer-signed commitment opening a document content-key epoch, preventing server-planted content keys.",
  {
    authorizingManifestHashes:
      "Canonically sorted container manifest hashes covering the signer's authorizing root-to-leaf container path(s) when the epoch opened.",
    contentKeyCommitment:
      "Authoritative HKDF commitment to the epoch's document DEK.",
    contentKeyEpoch: "Document content-key epoch opened by this signed bundle.",
    linkSetManifestHash:
      "Verified document link-set manifest head when this epoch was opened.",
    openingContainerManifestHashes:
      "Canonically sorted container manifest hashes covering every linked container in `linkSetManifestHash` when the epoch opened.",
    predecessorBridgeHash:
      "Domain hash of the epoch's predecessor bridge, or null at epoch 1.",
    sealedKeyringHash:
      "Domain hash of the epoch's sealed DEK keyring, or null at epoch 1.",
    signature: "Base64-encoded ML-DSA-87 signature by the opening writer.",
    signerDeviceId:
      "Device identity (`device:<deviceId>:<stateHash>` or root signer name) that produced the signature.",
    signerKeyFingerprint: "SHA-256 fingerprint of the signer's ML-DSA-87 key.",
  },
);

describeSchema(
  DocumentDekLogEpochResponseSchema,
  "One epoch entry in a document's append-only DEK rotation log.",
  {
    predecessorBridge:
      "Write-once predecessor bridge for epoch >= 2, or null at epoch 1.",
    sealedKeyring:
      "Sealed DEK keyring only when this epoch matches `keyringForEpoch`; null otherwise.",
    signedBundle:
      "Write-once ML-DSA-87 writer-signed commitment that opened this epoch.",
    targets:
      "Retained container wraps filtered to containers on the requester's authorizing paths.",
  },
);

describeSchema(
  DocumentDekLogResponseSchema,
  "One bounded page of a document's append-only DEK rotation log for wrap-backstop recovery and keyring repair.",
  {
    epochs: "Ordered historical epochs after `afterKeyEpoch`.",
    hasMore: "True when epochs above this page's last remain unserved.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the served DEK bundle leaves and their opening link-set manifest heads when an active transparency log is configured.",
  },
);
