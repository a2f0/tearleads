import { describeSchema } from "../jsonSchemaAnnotations";
import {
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
} from "../request";
import {
  TransparencyCheckpointResponseSchema,
  TransparencyConsistencyProofResponseSchema,
  TransparencyInclusionProofEntrySchema,
  TransparencyInclusionProofResponseSchema,
  TransparencyLogCheckpointResponseSchema,
  TransparencyLogProofBundleSchema,
  TransparencyMonitorEntriesResponseSchema,
  TransparencyMonitorEntryResponseSchema,
  TransparencyProofEnvelopeSchema,
  TransparencyRedactedEntryResponseSchema,
  TransparencySourceCheckpointResponseSchema,
  TransparencyTileResponseSchema,
  TransparencyVisibleEntryResponseSchema,
  TransparencyWitnessCosignatureResponseSchema,
} from "../response";

describeSchema(
  TransparencyWitnessCosignatureResponseSchema,
  "One verified witness cosignature over a transparency checkpoint note and Unix timestamp.",
  {
    algorithm:
      "Cosignature algorithm tag (`ed25519-cosignature-v1` or `tearleads-ml-dsa-87`).",
    signature: "Canonical base64 witness cosignature bytes.",
    timestampUnixSeconds:
      "Witness-signed POSIX timestamp in seconds bound inside the cosignature payload.",
    witnessId: "Pinned witness identifier / C2SP verifying key name.",
  },
);

describeSchema(
  TransparencyCheckpointResponseSchema,
  "Dual-signed RFC 6962 / C2SP transparency log checkpoint with optional witness cosignatures.",
  {
    c2spNoteSignature:
      "Optional auxiliary Ed25519 C2SP signed-note signature for external witness interoperability.",
    issuedAt:
      "Canonical UTC ISO-8601 timestamp when the log signed the checkpoint.",
    logId:
      "Canonical schema-less C2SP origin identifying the transparency log.",
    logKeyFingerprint:
      "SHA-256 hex fingerprint of the log's authoritative ML-DSA-87 public key.",
    logRoot: "64-character lowercase hex RFC 6962 Merkle tree root hash.",
    mapRoot:
      "Optional 64-character lowercase hex verifiable map root (null in Option A).",
    signature: "Authoritative canonical base64 ML-DSA-87 log signature.",
    treeSize: "Number of leaves committed by `logRoot`.",
    version: "Checkpoint wire format version (`1`).",
    witnessCosignatures:
      "Up to 64 attached witness cosignatures over the canonical checkpoint note.",
  },
);

describeSchema(
  TransparencySourceCheckpointResponseSchema,
  "Predecessor transparency log checkpoint committed at shard cutover, rotation, or disaster recovery.",
  {
    breakGlassDr:
      "True when initialized from a break-glass disaster-recovery backup restore.",
    sourceLogId: "Predecessor log identifier.",
    sourceLogRoot:
      "64-character lowercase hex RFC 6962 root of the predecessor log.",
    sourceTreeSize: "Predecessor tree size at the cutover boundary.",
  },
);

describeSchema(
  TransparencyLogCheckpointResponseSchema,
  "Latest transparency log frontier metadata, log-signed checkpoint, and witness-cosigned checkpoint.",
  {
    c2spLogVkey:
      "Optional C2SP Ed25519 verifying key string for external witness interoperability.",
    genesisLogRoot: "RFC 6962 root hash at `genesisTreeSize`.",
    genesisTreeSize:
      "Size of the imported genesis snapshot (`0` on greenfield logs).",
    logId:
      "Canonical schema-less C2SP origin identifying the transparency log.",
    logKeyFingerprint:
      "SHA-256 hex fingerprint of the log's authoritative ML-DSA-87 public key.",
    sequencedTreeSize: "Total leaves committed in dense log storage.",
    signedCheckpoint:
      "Latest ML-DSA-87-signed checkpoint, or null before the first checkpoint is signed.",
    signedTreeSize: "Highest tree size covered by `signedCheckpoint`.",
    sourceCheckpoint:
      "Predecessor log checkpoint for non-greenfield logs, or null on greenfield logs.",
    status: "Published log lifecycle state (`active`, `frozen`, or `retired`).",
    witnessedAt:
      "UTC ISO-8601 server timestamp when `witnessedCheckpoint` was last refreshed, or null.",
    witnessedCheckpoint:
      "Latest quorum-verified witness-cosigned checkpoint, or null before first witness quorum.",
    witnessedTreeSize: "Highest tree size covered by `witnessedCheckpoint`.",
  },
);

describeSchema(
  TransparencyTileResponseSchema,
  "Opaque height-8 RFC 6962 / C2SP Merkle subtree tile carrying zero tenant metadata.",
  {
    hashesHex:
      "Concatenation of `tileWidth` 64-character lowercase hex RFC 6962 subtree digests.",
    logId: "Canonical transparency log identifier.",
    tileIndex: "Zero-based tile index within `tileLevel`.",
    tileLevel: "Tile level `0..=7` (tree height `tileLevel * 8`).",
    tileWidth:
      "Number of complete 32-byte subtree hashes in this tile (`1..=256`).",
  },
);

describeSchema(
  TransparencyInclusionProofResponseSchema,
  "RFC 9162 Merkle inclusion proof binding one leaf hash to a committed transparency tree size.",
  {
    auditPath: "Ordered 64-character lowercase hex RFC 6962 sibling digests.",
    leafHash: "64-character lowercase hex RFC 6962 leaf digest.",
    leafIndex: "Zero-based dense leaf index in the transparency log.",
    logId: "Canonical transparency log identifier.",
    treeSize: "Committed tree size the proof verifies against.",
  },
);

describeSchema(
  TransparencyConsistencyProofResponseSchema,
  "RFC 9162 Merkle consistency proof showing an older transparency tree is a prefix of a newer one.",
  {
    firstTreeSize: "Older tree size (`0 <= firstTreeSize <= secondTreeSize`).",
    logId: "Canonical transparency log identifier.",
    nodeHashes:
      "Ordered 64-character lowercase hex RFC 6962 consistency digests.",
    secondTreeSize: "Newer committed tree size.",
  },
);

describeSchema(
  TransparencyVisibleEntryResponseSchema,
  "An authorized transparency log entry exposing its canonical leaf payload and lineage digests.",
  {
    canonicalLeafJson:
      "Exact canonical UTF-8 JSON leaf payload whose framed RFC 6962 digest equals `leafHash`.",
    isTerminal:
      "True when the leaf terminates or locks its `objectKey` (`root_identity_pop` or `purge_proof`).",
    leafHash: "64-character lowercase hex RFC 6962 leaf digest.",
    leafIndex: "Zero-based dense position in the transparency log.",
    leafKind: "Canonical `v1` transparency leaf kind.",
    lineageHash:
      "64-character lowercase hex digest that any direct successor on `objectKey` must cite in `prevHash`.",
    objectKey: "Canonical `v1` object lineage key.",
    prevHash: "Prior committed lineage digest, or null on an initial leaf.",
    sequencedAt: "UTC ISO-8601 server timestamp when the entry was sequenced.",
    visible:
      "Discriminator indicating the caller is authorized to inspect this leaf.",
  },
);

describeSchema(
  TransparencyRedactedEntryResponseSchema,
  "An unauthorized transparency log entry redacted to its opaque index and leaf hash.",
  {
    leafHash: "64-character lowercase hex RFC 6962 leaf digest.",
    leafIndex: "Zero-based dense position in the transparency log.",
    visible:
      "Discriminator indicating this entry is outside the caller's authorized scope.",
  },
);

describeSchema(
  TransparencyMonitorEntryResponseSchema,
  "One entry in a tenant-scoped transparency monitor page: either full authorized leaf data or an opaque hash.",
);

describeSchema(
  TransparencyMonitorEntriesResponseSchema,
  "A contiguous page of tenant-scoped transparency log entries bounded by the signed tree size.",
  {
    entries: "Contiguous monitor entries starting at `startIndex`.",
    hasMore: "True when additional signed entries exist after this page.",
    logId: "Canonical transparency log identifier.",
    nextStartIndex:
      "Next leaf index to fetch when `hasMore` is true, or null at the end of the signed tree.",
    startIndex: "First dense leaf index requested for this page.",
    treeSize: "Signed tree size bounding this page.",
    twoFactorWithheldOrganizationIds:
      "Sorted organization ids where the caller is a verified member whose session lacks required two-factor authentication, so those entries were withheld on this page.",
  },
);

describeSchema(
  OptionalKnownTransparencyCheckpointsHeadersSchema,
  `Optional request header carrying the client's pinned transparency log tree sizes (\`${KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME}\`).`,
  {
    [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]:
      "JSON object mapping up to 64 transparency logIds to `{ seenTreeSize, witnessedTreeSize }` so the API can attach RFC 9162 consistency proofs from the client's pinned checkpoints.",
  },
);

describeSchema(
  TransparencyInclusionProofEntrySchema,
  "One deduplicated RFC 9162 Merkle inclusion proof entry inside a multi-log proof bundle.",
  {
    auditPath:
      "Ordered 64-character lowercase hex RFC 6962 sibling hashes from leaf to root.",
    leafHash: "64-character lowercase hex RFC 6962 leaf digest.",
    leafIndex: "Zero-based dense leaf index in the transparency log.",
    lineageHash:
      "Optional 64-character lowercase hex lineage digest for this leaf (e.g. bundleHash for DEK bundles, eventHash for attachment bindings) so cold clients can match prevHash hints without extra round-trips.",
    prevHash:
      "Optional 64-character lowercase hex predecessor lineage digest committed in this leaf, or null on an initial leaf.",
  },
);

describeSchema(
  TransparencyLogProofBundleSchema,
  "Per-log transparency proof bundle binding current and witnessed checkpoints, consistency proofs, and deduplicated leaf inclusion proofs.",
  {
    clientConsistencyProof:
      "RFC 9162 consistency proof binding the client's known seen tree size (or non-empty genesis anchor) to `currentCheckpoint`.",
    clientWitnessConsistencyProof:
      "RFC 9162 consistency proof binding the client's known witnessed tree size (or non-empty genesis anchor) to `witnessedCheckpoint`.",
    currentCheckpoint:
      "Latest ML-DSA-87 log-signed checkpoint covering every included leaf in this bundle.",
    inclusions:
      "Deduplicated RFC 9162 inclusion proofs for up to 1,024 prioritized leaves in this response. On large batches exceeding 1,024 leaves (such as full staged carried-rekey rotations, wide writer-projection or document-pull batches, deep purge histories, or wide attachment listings), primary purge/DEK/binding/head leaves are always included first and clients must verify any remaining leaves (policy heads, historical policy references, historical or carried manifests, or overflow DEK/attachment leaves) against the same verified `currentCheckpoint` via `GET /transparency/logs/{logId}/proofs/inclusion` before accepting them (resolving overflow `prevHash`/canonical leaves for historical DEK epochs via `GET /documents/{documentId}/dek-log` or `GET /transparency/logs/{logId}/entries`, and for replaced/re-bound attachment slots via `GET /transparency/logs/{logId}/entries`).",
    logId: "Authoritative canonical transparency log identifier.",
    witnessConsistencyProof:
      "RFC 9162 consistency proof binding `witnessedCheckpoint` to `currentCheckpoint`.",
    witnessedCheckpoint: "Latest quorum-witnessed checkpoint for `logId`.",
  },
);

describeSchema(
  TransparencyProofEnvelopeSchema,
  "Unified multi-log Gate 3 transparency proof envelope keyed by distinct logId bundles (at most 1,024 inline leaf inclusions per log bundle; verify any overflow leaves via `GET /transparency/logs/{logId}/proofs/inclusion`).",
  {
    logs: "Distinct per-log proof bundles covering the prioritized transparency leaves in the response.",
  },
);
