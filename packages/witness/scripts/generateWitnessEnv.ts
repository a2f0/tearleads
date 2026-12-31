#!/usr/bin/env bun
// Generates paired `.secrets/<tier>/witness.env` and `.secrets/<tier>/worker.env`
// exports for Tearleads' Cloudflare C2SP witness Worker.
import { parseCanonicalDecimal } from "@tearleads/api-shared/c2sp";
import {
  formatGeneratedWitnessEnv,
  generateCloudflareWitnessEnv,
  type WitnessDeploymentTier,
  type WitnessEnvOutputTarget,
} from "../src/envGenerator";

const USAGE = `Usage: bun packages/witness/scripts/generateWitnessEnv.ts --tier <staging|prod> --domain <domain> [options]

Options:
  --tier <staging|prod>             Deployment tier (required)
  --domain <domain>                 Zone domain, e.g. tearleads.com (required)
  --log-id <origin>                 Override active logId (default: TRANSPARENCY_ACTIVE_LOG_ID or transparency.<domain>/v1/<tier>)
  --slots <N>                       Witness slot count (default: 1 staging, 4 prod)
  --required-witnesses <M>          Quorum threshold M (default: 1 staging, 3 prod)
  --max-colluding-faults <f>        Collusion tolerance f (default: 0 staging, 1 prod)
  --generate-log-seeds              Also generate fresh ML-DSA-87 + C2SP Ed25519 log seeds
  --target <all|witness-env|worker-env>  Output section (default: all)
  -h, --help                        Show this help text`;

function parsePositiveInt(raw: string, flag: string): number {
  return parseCanonicalDecimal(raw, flag);
}

function nextArg(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

const args = process.argv.slice(2);
let tier: WitnessDeploymentTier | undefined;
let domain: string | undefined;
let logId: string | undefined;
let slotCount: number | undefined;
let requiredWitnesses: number | undefined;
let maxColludingFaults: number | undefined;
let generateLogSeeds = false;
let target: WitnessEnvOutputTarget = "all";

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "-h" || arg === "--help") {
    console.log(USAGE);
    process.exit(0);
  }
  if (arg === "--tier") {
    const value = nextArg(args, index, arg);
    if (value !== "staging" && value !== "prod") {
      throw new Error(
        `Unsupported --tier '${value}' (expected staging or prod)`,
      );
    }
    tier = value;
    index += 1;
  } else if (arg === "--domain") {
    domain = nextArg(args, index, arg);
    index += 1;
  } else if (arg === "--log-id") {
    logId = nextArg(args, index, arg);
    index += 1;
  } else if (arg === "--slots") {
    slotCount = parsePositiveInt(nextArg(args, index, arg), arg);
    index += 1;
  } else if (arg === "--required-witnesses") {
    requiredWitnesses = parsePositiveInt(nextArg(args, index, arg), arg);
    index += 1;
  } else if (arg === "--max-colluding-faults") {
    maxColludingFaults = parsePositiveInt(nextArg(args, index, arg), arg);
    index += 1;
  } else if (arg === "--generate-log-seeds") {
    generateLogSeeds = true;
  } else if (arg === "--target") {
    const value = nextArg(args, index, arg);
    if (value !== "all" && value !== "witness-env" && value !== "worker-env") {
      throw new Error(
        `Unsupported --target '${value}' (expected all, witness-env, or worker-env)`,
      );
    }
    target = value;
    index += 1;
  } else {
    throw new Error(`Unknown argument '${arg}'`);
  }
}

if (tier === undefined || domain === undefined) {
  console.error("ERROR: --tier and --domain are required.\n");
  console.error(USAGE);
  process.exit(1);
}

const bundle = generateCloudflareWitnessEnv({
  domain,
  generateLogSeeds,
  logId,
  maxColludingFaults,
  requiredWitnesses,
  slotCount,
  tier,
});
process.stdout.write(formatGeneratedWitnessEnv(bundle, target));
