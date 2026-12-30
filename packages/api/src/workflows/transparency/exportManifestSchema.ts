import { z } from "zod";

export type TransparencyManifestTier = "local" | "prod" | "staging";

export interface TransparencyManifestSourceCheckpoint {
  readonly breakGlassDr: boolean;
  readonly logId: string;
  readonly logRoot: string;
  readonly treeSize: number;
}

export interface TransparencyManifestGenesisAnchor {
  readonly logRoot: string;
  readonly sourceCheckpoint: TransparencyManifestSourceCheckpoint | null;
  readonly treeSize: number;
}

export interface TransparencyManifestWitness {
  readonly algorithm: "ed25519-cosignature-v1";
  readonly publicKey: string;
  readonly witnessId: string;
}

export interface TransparencyManifestTrustedLog {
  readonly c2spEd25519PublicKey: string | null;
  readonly genesisAnchor: TransparencyManifestGenesisAnchor;
  readonly logId: string;
  readonly logMlDsa87PublicKey: string;
  readonly maxColludingFaults: number;
  readonly requiredWitnesses: number;
  readonly witnesses: readonly TransparencyManifestWitness[];
}

export interface TransparencyTrustManifest {
  readonly globalLog: TransparencyManifestTrustedLog;
  readonly orgShards: Readonly<Record<string, TransparencyManifestTrustedLog>>;
  readonly tier: TransparencyManifestTier;
  readonly version: 1;
}

const SourceCheckpointSchema = z.strictObject({
  breakGlassDr: z.boolean(),
  logId: z.string(),
  logRoot: z.string(),
  treeSize: z.number(),
});

const GenesisAnchorSchema = z.strictObject({
  logRoot: z.string(),
  sourceCheckpoint: SourceCheckpointSchema.nullable(),
  treeSize: z.number(),
});

const WitnessSchema = z.strictObject({
  algorithm: z.literal("ed25519-cosignature-v1"),
  publicKey: z.string(),
  witnessId: z.string(),
});

const TrustedLogSchema = z.strictObject({
  c2spEd25519PublicKey: z.string().nullable(),
  genesisAnchor: GenesisAnchorSchema,
  logId: z.string(),
  logMlDsa87PublicKey: z.string(),
  maxColludingFaults: z.number(),
  requiredWitnesses: z.number(),
  witnesses: z.array(WitnessSchema),
});

const TransparencyTrustManifestSchema = z.strictObject({
  globalLog: TrustedLogSchema,
  orgShards: z.record(z.string(), TrustedLogSchema),
  tier: z.enum(["local", "staging", "prod"]),
  version: z.literal(1),
});

/**
 * Parses a Rust-core-validated `TransparencyTrustManifest` JSON string into a
 * strongly typed object without TypeScript type assertions.
 */
export function parseValidatedTransparencyManifest(
  manifestJson: string,
): TransparencyTrustManifest {
  const parsed: unknown = JSON.parse(manifestJson);
  const result = TransparencyTrustManifestSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path =
      issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new Error(
      `Validated transparency trust manifest has unsupported witness or field structure (${path}${issue?.message ?? "invalid shape"})`,
    );
  }
  return result.data;
}
