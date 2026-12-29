export const transparencyCheckpointInvariantsRefinement = {
  description:
    "signedTreeSize <= sequencedTreeSize, witnessedTreeSize <= signedTreeSize, witnessedCheckpoint/witnessedAt presence matches, and checkpoint logId/treeSize match the log frontier",
  id: "response.transparency-checkpoint-invariants",
} as const;

export const transparencyTileWidthHashesRefinement = {
  description: "hashesHex length equals tileWidth * 64",
  id: "response.transparency-tile-width-hashes",
} as const;

export const transparencyInclusionProofBoundsRefinement = {
  description: "treeSize >= 1 and leafIndex < treeSize",
  id: "response.transparency-inclusion-proof-bounds",
} as const;

export const transparencyInclusionQuerySelectorRefinement = {
  description:
    "exactly one of leafIndex or leafHash is provided, and leafIndex < treeSize when leafIndex is given",
  id: "request.transparency-inclusion-query-selector",
} as const;

export const transparencyConsistencyProofOrderRefinement = {
  description: "firstTreeSize <= secondTreeSize",
  id: "response.transparency-consistency-proof-order",
} as const;

export const transparencyConsistencyQueryOrderRefinement = {
  description: "first <= second",
  id: "request.transparency-consistency-query-order",
} as const;

export const transparencyMonitorEntriesContiguousRefinement = {
  description:
    "entries are dense and contiguous starting at startIndex and nextStartIndex matches hasMore",
  id: "response.transparency-monitor-entries-contiguous",
} as const;

export const transparencyKnownCheckpointsHeaderRefinement = {
  description:
    "X-Tearleads-Known-Checkpoints parses as a JSON object mapping at most 64 valid transparency logIds to { seenTreeSize, witnessedTreeSize } with witnessedTreeSize <= seenTreeSize",
  id: "request.transparency-known-checkpoints-header",
} as const;

export const transparencyProofEnvelopeUniqueLogsRefinement = {
  description:
    "transparencyProof.logs contains distinct logIds whose checkpoints match each bundle logId and satisfy witnessedCheckpoint.treeSize <= currentCheckpoint.treeSize",
  id: "response.transparency-proof-envelope-unique-logs",
} as const;

export const transparencyProofOperationRefinements = [
  transparencyKnownCheckpointsHeaderRefinement,
  transparencyProofEnvelopeUniqueLogsRefinement,
] as const;
