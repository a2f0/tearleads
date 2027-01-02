import { expect, test } from "bun:test";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
  VerifiedAccessManifestCheckpointEvidence,
} from "../index";

type RawAccessManifestCheckpointEvidence = {
  readonly checkpoint: AccessManifestCheckpoint;
  readonly manifest: AccessManifest;
  readonly manifestHash: string;
};
const rawCheckpointEvidenceIsVerified: RawAccessManifestCheckpointEvidence extends VerifiedAccessManifestCheckpointEvidence
  ? true
  : false = false;

test("access manifest checkpoint evidence requires a verification brand", () => {
  expect(rawCheckpointEvidenceIsVerified).toBe(false);
});
