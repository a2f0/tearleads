import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type {
  TransparencyManifestGenesisAnchor,
  TransparencyManifestSourceCheckpoint,
  TransparencyManifestTier,
} from "./exportManifestSchema";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

function normalizeTransparencyManifestTier(
  raw: string,
): TransparencyManifestTier {
  if (raw === "local") return "local";
  if (raw === "staging") return "staging";
  if (raw === "prod" || raw === "production") return "prod";
  throw new Error(
    `Unknown transparency manifest tier '${raw}' (expected local, staging, prod, or production)`,
  );
}

export type ExportManifestOutputFormat =
  "dotenv-capacitor" | "dotenv-web" | "json";

export type ExportTransparencyManifestCommand =
  | { readonly kind: "help" }
  | {
      readonly format: ExportManifestOutputFormat;
      readonly genesisAnchor?: TransparencyManifestGenesisAnchor | undefined;
      readonly kind: "export";
      readonly logId?: string | undefined;
      readonly tier: TransparencyManifestTier;
    }
  | {
      readonly envVarName: string;
      readonly genesisAnchor?: TransparencyManifestGenesisAnchor | undefined;
      readonly kind: "verify-env";
      readonly logId?: string | undefined;
      readonly tier: TransparencyManifestTier;
    }
  | {
      readonly filePath: string;
      readonly genesisAnchor?: TransparencyManifestGenesisAnchor | undefined;
      readonly kind: "verify-file";
      readonly logId?: string | undefined;
      readonly tier: TransparencyManifestTier;
    };

export const EXPORT_TRANSPARENCY_MANIFEST_USAGE = [
  "Usage: bun packages/api/scripts/exportTransparencyManifest.ts --tier <local|staging|prod|production> [options]",
  "",
  "Derives or verifies canonical client TransparencyTrustManifest JSON from",
  "TRANSPARENCY_ACTIVE_LOG_ID, TRANSPARENCY_LOG_SIGNING_CONFIG_JSON, and",
  "TRANSPARENCY_WITNESS_CONFIG_JSON (global-log-only manifests; fails closed",
  "if orgShards or /shards/ logs are configured or if a cutover logId omits genesis).",
  "",
  "Options:",
  "  --tier <local|staging|prod|production>   Deployment tier (required)",
  "  --log-id <logId>                         Override active logId",
  "  --format <json|dotenv-web|dotenv-capacitor>  Export format (default: json)",
  "  --verify-env <ENV_VAR>                   Verify client manifest from env var",
  "  --verify-file <PATH>                     Verify client manifest from file",
  "  --genesis-tree-size <N>                  Cutover/DR genesis tree size (0 = explicit greenfield)",
  "  --genesis-log-root <64-hex>              Cutover/DR genesis log root",
  "  --source-checkpoint-json <JSON>          Cutover/DR sourceCheckpoint object",
  "  -h, --help                               Show this help text",
].join("\n");

const CANONICAL_DECIMAL_REGEX = /^(?:0|[1-9][0-9]*)$/u;
const LOWERCASE_HEX_32_REGEX = /^[0-9a-f]{64}$/u;
const SOURCE_CHECKPOINT_KEYS = new Set([
  "breakGlassDr",
  "logId",
  "logRoot",
  "treeSize",
]);

function parseOutputFormat(raw: string): ExportManifestOutputFormat {
  if (raw === "json" || raw === "dotenv-web" || raw === "dotenv-capacitor") {
    return raw;
  }
  throw new Error(
    `Unknown --format '${raw}' (expected json, dotenv-web, or dotenv-capacitor)`,
  );
}

function parseNonNegativeSafeInt(raw: string, flag: string): number {
  if (!CANONICAL_DECIMAL_REGEX.test(raw)) {
    throw new Error(`${flag} must be a canonical non-negative integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || String(value) !== raw) {
    throw new Error(`${flag} exceeds JavaScript safe integer range`);
  }
  return value;
}

function readProp(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

function parseJsonUnknown(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${label} must be valid JSON`);
  }
}

function parseSourceCheckpointJson(
  raw: string,
): TransparencyManifestSourceCheckpoint {
  const parsed = parseJsonUnknown(raw, "--source-checkpoint-json");
  if (!isPlainObject(parsed)) {
    throw new Error("--source-checkpoint-json must be a JSON object");
  }
  const parsedKeys = new Set(Object.keys(parsed));
  if (
    parsedKeys.size !== SOURCE_CHECKPOINT_KEYS.size ||
    [...SOURCE_CHECKPOINT_KEYS].some((key) => !parsedKeys.has(key))
  ) {
    throw new Error(
      "--source-checkpoint-json must contain exact keys: breakGlassDr, logId, logRoot, treeSize",
    );
  }
  const breakGlassDr = readProp(parsed, "breakGlassDr");
  const logId = readProp(parsed, "logId");
  const logRoot = readProp(parsed, "logRoot");
  const treeSize = readProp(parsed, "treeSize");
  if (typeof breakGlassDr !== "boolean") {
    throw new Error("--source-checkpoint-json.breakGlassDr must be a boolean");
  }
  if (typeof logId !== "string" || logId.length === 0) {
    throw new Error(
      "--source-checkpoint-json.logId must be a non-empty string",
    );
  }
  if (typeof logRoot !== "string" || !LOWERCASE_HEX_32_REGEX.test(logRoot)) {
    throw new Error(
      "--source-checkpoint-json.logRoot must be 64-character lowercase hex",
    );
  }
  if (
    typeof treeSize !== "number" ||
    !Number.isSafeInteger(treeSize) ||
    treeSize <= 0
  ) {
    throw new Error(
      "--source-checkpoint-json.treeSize must be a positive safe integer",
    );
  }
  return { breakGlassDr, logId, logRoot, treeSize };
}

function buildGenesisAnchorOption(input: {
  readonly genesisLogRoot: string | undefined;
  readonly genesisTreeSizeRaw: string | undefined;
  readonly sourceCheckpointRaw: string | undefined;
}): TransparencyManifestGenesisAnchor | undefined {
  const { genesisLogRoot, genesisTreeSizeRaw, sourceCheckpointRaw } = input;
  const anySet =
    genesisLogRoot !== undefined ||
    genesisTreeSizeRaw !== undefined ||
    sourceCheckpointRaw !== undefined;
  if (!anySet) {
    return undefined;
  }
  if (genesisTreeSizeRaw === undefined) {
    throw new Error(
      "--genesis-tree-size is required when specifying genesis anchor flags",
    );
  }
  const treeSize = parseNonNegativeSafeInt(
    genesisTreeSizeRaw,
    "--genesis-tree-size",
  );
  if (treeSize === 0) {
    if (sourceCheckpointRaw !== undefined) {
      throw new Error(
        "--source-checkpoint-json must not be set when --genesis-tree-size is 0",
      );
    }
    if (
      genesisLogRoot !== undefined &&
      genesisLogRoot !== RFC6962_EMPTY_TREE_HASH
    ) {
      throw new Error(
        "--genesis-log-root must equal the RFC 6962 empty tree hash when --genesis-tree-size is 0",
      );
    }
    return {
      logRoot: RFC6962_EMPTY_TREE_HASH,
      sourceCheckpoint: null,
      treeSize: 0,
    };
  }
  if (genesisLogRoot === undefined || sourceCheckpointRaw === undefined) {
    throw new Error(
      "Non-zero --genesis-tree-size requires both --genesis-log-root and --source-checkpoint-json",
    );
  }
  if (!LOWERCASE_HEX_32_REGEX.test(genesisLogRoot)) {
    throw new Error("--genesis-log-root must be 64-character lowercase hex");
  }
  return {
    logRoot: genesisLogRoot,
    sourceCheckpoint: parseSourceCheckpointJson(sourceCheckpointRaw),
    treeSize,
  };
}

const VALUE_FLAGS = new Set([
  "--format",
  "--genesis-log-root",
  "--genesis-tree-size",
  "--log-id",
  "--source-checkpoint-json",
  "--tier",
  "--verify-env",
  "--verify-file",
]);

function parseValueFlags(argv: readonly string[]): ReadonlyMap<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!VALUE_FLAGS.has(token)) {
      throw new Error(
        `Unknown exportTransparencyManifest.ts argument '${token}'`,
      );
    }
    if (flags.has(token)) {
      throw new Error(`Duplicate flag ${token}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.length === 0) {
      throw new Error(`Missing value for ${token}`);
    }
    flags.set(token, value);
    index += 1;
  }
  return flags;
}

/**
 * Strictly parses CLI arguments for
 * `packages/api/scripts/exportTransparencyManifest.ts` into a closed command.
 */
export function parseExportTransparencyManifestArgs(
  argv: readonly string[],
): ExportTransparencyManifestCommand {
  if (argv.includes("-h") || argv.includes("--help")) {
    return { kind: "help" };
  }

  const flags = parseValueFlags(argv);
  const tierRaw = flags.get("--tier");
  if (tierRaw === undefined) {
    throw new Error("--tier <local|staging|prod|production> is required");
  }
  const tier = normalizeTransparencyManifestTier(tierRaw);
  const logId = flags.get("--log-id");
  const formatRaw = flags.get("--format");
  const verifyEnv = flags.get("--verify-env");
  const verifyFile = flags.get("--verify-file");
  if (verifyEnv !== undefined && verifyFile !== undefined) {
    throw new Error("--verify-env and --verify-file cannot be used together");
  }
  if (
    formatRaw !== undefined &&
    (verifyEnv !== undefined || verifyFile !== undefined)
  ) {
    throw new Error(
      "--format cannot be combined with --verify-env or --verify-file",
    );
  }

  const genesisAnchor = buildGenesisAnchorOption({
    genesisLogRoot: flags.get("--genesis-log-root"),
    genesisTreeSizeRaw: flags.get("--genesis-tree-size"),
    sourceCheckpointRaw: flags.get("--source-checkpoint-json"),
  });
  const shared = {
    ...(genesisAnchor === undefined ? {} : { genesisAnchor }),
    ...(logId === undefined ? {} : { logId }),
    tier,
  };

  if (verifyEnv !== undefined) {
    return { ...shared, envVarName: verifyEnv, kind: "verify-env" };
  }
  if (verifyFile !== undefined) {
    return { ...shared, filePath: verifyFile, kind: "verify-file" };
  }
  return {
    ...shared,
    format: formatRaw === undefined ? "json" : parseOutputFormat(formatRaw),
    kind: "export",
  };
}

export function formatExportedTransparencyManifest(
  manifestJson: string,
  format: ExportManifestOutputFormat,
): string {
  if (format === "json") {
    return manifestJson;
  }
  if (manifestJson.includes("'")) {
    throw new Error(
      "Refusing to emit single-quoted shell export because manifest JSON contains a single quote",
    );
  }
  const envName =
    format === "dotenv-web"
      ? "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON"
      : "VITE_TRANSPARENCY_TRUST_MANIFEST_JSON";
  return `export ${envName}='${manifestJson}'`;
}
