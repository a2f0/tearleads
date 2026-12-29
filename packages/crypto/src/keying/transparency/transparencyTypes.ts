export interface TransparencyInclusionProof {
  version: 1;
  treeSize: number;
  leafIndex: number;
  auditPath: readonly string[];
}

export interface TransparencyConsistencyProof {
  version: 1;
  previousTreeSize: number;
  treeSize: number;
  nodeHashes: readonly string[];
}

export interface TransparencyTreeCheckpoint {
  readonly logId: string;
  readonly treeSize: number;
  readonly rootHash: string;
}
