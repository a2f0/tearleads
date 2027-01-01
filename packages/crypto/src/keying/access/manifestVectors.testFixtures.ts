import { expectVerifierVectorFile } from "../core/keyingVectors.testFixtures";
import type { KeyingVerificationResult } from "../core/verificationError";

interface ManifestInput {
  readonly expectedManifestHash: string;
  readonly localCheckpoint?: unknown;
  readonly manifest?: unknown;
}

interface VerifiedManifest {
  readonly checkpoint: unknown;
  readonly manifest: unknown;
  readonly manifestHash: string;
  readonly state: unknown;
}

/**
 * Holds a manifest verifier to its vector file. A vector holds a scene as
 * `input`, what the verifier is handed, and as `crossing`, what of it crosses
 * into the core: its `evidence`, and the manifest it is held to.
 */
export async function expectManifestVectorFile<Input extends ManifestInput>(
  file: string,
  header: readonly string[],
  op: string,
  scenes: readonly (readonly [name: string, scene: object])[],
  evidence: (input: Input) => object,
  verify: (input: Input) => Promise<KeyingVerificationResult<VerifiedManifest>>,
): Promise<void> {
  await expectVerifierVectorFile(
    file,
    header,
    op,
    scenes,
    (input: Input) => ({
      ...evidence(input),
      expectedManifestHash: input.expectedManifestHash,
      manifest: input.manifest,
      localCheckpoint: input.localCheckpoint,
    }),
    verify,
    ({ manifest, manifestHash, state, checkpoint }) => ({
      manifest,
      manifestHash,
      state,
      checkpoint,
    }),
  );
}
