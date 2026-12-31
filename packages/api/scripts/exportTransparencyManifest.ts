#!/usr/bin/env bun
// Derives canonical client TransparencyTrustManifest JSON directly from
// API transparency worker secrets (TRANSPARENCY_ACTIVE_LOG_ID,
// TRANSPARENCY_LOG_SIGNING_CONFIG_JSON, TRANSPARENCY_WITNESS_CONFIG_JSON),
// validates it with Rust @tearleads/core, or verifies a client manifest
// against the API environment fail-closed.
import { readFileSync } from "node:fs";
import {
  deriveTransparencyTrustManifestFromEnv,
  verifyClientManifestMatchesApiEnv,
} from "../src/workflows/transparency/exportManifest";
import {
  EXPORT_TRANSPARENCY_MANIFEST_USAGE,
  formatExportedTransparencyManifest,
  parseExportTransparencyManifestArgs,
} from "../src/workflows/transparency/exportManifestCli";

const command = parseExportTransparencyManifestArgs(process.argv.slice(2));

switch (command.kind) {
  case "help": {
    console.log(EXPORT_TRANSPARENCY_MANIFEST_USAGE);
    break;
  }
  case "export": {
    const derived = deriveTransparencyTrustManifestFromEnv(process.env, {
      genesisAnchor: command.genesisAnchor,
      logId: command.logId,
      tier: command.tier,
    });
    console.log(
      formatExportedTransparencyManifest(derived.manifestJson, command.format),
    );
    break;
  }
  case "verify-env":
  case "verify-file": {
    const rawManifest =
      command.kind === "verify-env"
        ? process.env[command.envVarName]
        : readFileSync(command.filePath, "utf8");
    if ((rawManifest ?? "").trim().length === 0) {
      throw new Error(
        command.kind === "verify-env"
          ? `Transparency trust manifest env var '${command.envVarName}' is empty or unset`
          : `Transparency trust manifest file '${command.filePath}' is empty`,
      );
    }
    const verified = verifyClientManifestMatchesApiEnv(
      rawManifest,
      process.env,
      {
        genesisAnchor: command.genesisAnchor,
        logId: command.logId,
        tier: command.tier,
      },
    );
    console.log(
      `Verified transparency trust manifest for '${verified.logId}' (tier ${verified.tier}, key fingerprint ${verified.logKeyFingerprint.slice(0, 12)}..., genesis treeSize=${verified.genesisTreeSize}, quorum ${verified.requiredWitnesses}-of-${verified.witnessCount}, f=${verified.maxColludingFaults}, ${verified.orgShardCount} org shard(s)).`,
    );
    break;
  }
}
