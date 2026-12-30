import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serializeKeyingCanonicalJson } from "@tearleads/crypto";
import {
  deriveTransparencyTrustManifestFromEnv,
  verifyClientManifestMatchesApiEnv,
} from "./exportManifest";
import {
  formatExportedTransparencyManifest,
  parseExportTransparencyManifestArgs,
} from "./exportManifestCli";
import type { TransparencyTrustManifest } from "./exportManifestSchema";
import { createTestWitnessTarget } from "./sequencerWitness.testFixtures";

function createProdCliEnv(
  logId = "transparency.tearleads.com/v1/prod",
): NodeJS.ProcessEnv {
  const witnesses = [0xa1, 0xa2, 0xa3, 0xa4].map((seed, index) =>
    createTestWitnessTarget(`w${index + 1}.cli.example/v1`, seed),
  );
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      {
        c2spEd25519SeedBase64: Buffer.alloc(32, 0x22).toString("base64"),
        logId,
        mlDsa87SeedBase64: Buffer.alloc(32, 0x11).toString("base64"),
      },
    ]),
    TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
      {
        logId,
        maxColludingFaults: 1,
        requiredWitnesses: 3,
        witnesses: witnesses.map((item) => ({
          submissionUrl: `https://${item.target.witnessId}`,
          vkey: item.vkey,
        })),
      },
    ]),
  };
}

describe("exportTransparencyManifest CLI", () => {
  test("parses closed CLI arguments and formats shell exports safely", () => {
    expect(parseExportTransparencyManifestArgs(["--help"])).toEqual({
      kind: "help",
    });
    expect(
      parseExportTransparencyManifestArgs([
        "--tier",
        "production",
        "--format",
        "dotenv-web",
      ]),
    ).toEqual({
      format: "dotenv-web",
      kind: "export",
      tier: "prod",
    });
    expect(
      parseExportTransparencyManifestArgs([
        "--tier",
        "staging",
        "--verify-env",
        "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON",
      ]),
    ).toEqual({
      envVarName: "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON",
      kind: "verify-env",
      tier: "staging",
    });
    expect(
      parseExportTransparencyManifestArgs([
        "--tier",
        "prod",
        "--verify-file",
        "/tmp/manifest.json",
        "--genesis-tree-size",
        "10",
        "--genesis-log-root",
        "a".repeat(64),
        "--source-checkpoint-json",
        JSON.stringify({
          breakGlassDr: false,
          logId: "transparency.tearleads.com/v1/prod/old",
          logRoot: "b".repeat(64),
          treeSize: 10,
        }),
      ]),
    ).toMatchObject({
      filePath: "/tmp/manifest.json",
      genesisAnchor: { treeSize: 10 },
      kind: "verify-file",
      tier: "prod",
    });

    for (const badArgs of [
      [],
      ["--tier", "unknown"],
      ["--tier", "prod", "--tier", "prod"],
      ["--tier", "prod", "--unknown"],
      ["--tier", "prod", "--format", "yaml"],
      ["--tier", "prod", "--verify-env", "A", "--verify-file", "B"],
      ["--tier", "prod", "--format", "json", "--verify-env", "A"],
      ["--tier", "prod", "--genesis-tree-size", "5"],
      ["--tier", "prod", "--genesis-log-root", "a".repeat(64)],
      [
        "--tier",
        "prod",
        "--genesis-tree-size",
        "0",
        "--source-checkpoint-json",
        "{}",
      ],
    ]) {
      expect(() => parseExportTransparencyManifestArgs(badArgs)).toThrow();
    }

    expect(formatExportedTransparencyManifest('{"v":1}', "dotenv-web")).toBe(
      "export BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON='{\"v\":1}'",
    );
    expect(
      formatExportedTransparencyManifest('{"v":1}', "dotenv-capacitor"),
    ).toBe("export VITE_TRANSPARENCY_TRUST_MANIFEST_JSON='{\"v\":1}'");
    expect(() =>
      formatExportedTransparencyManifest("{'bad':1}", "dotenv-web"),
    ).toThrow("single quote");
  });

  test("CLI script exports and verifies manifests end-to-end without leaking secret seeds", () => {
    const scriptPath = resolve(
      import.meta.dir,
      "../../../scripts/exportTransparencyManifest.ts",
    );
    const env = createProdCliEnv();
    const mlSeedB64 = Buffer.alloc(32, 0x11).toString("base64");
    const c2spSeedB64 = Buffer.alloc(32, 0x22).toString("base64");
    const runCli = (args: readonly string[], extraEnv?: NodeJS.ProcessEnv) =>
      Bun.spawnSync([process.execPath, scriptPath, ...args], {
        env: { ...process.env, ...env, ...extraEnv },
        stderr: "pipe",
        stdout: "pipe",
      });

    const exported = runCli(["--tier", "production"]);
    expect(exported.exitCode).toBe(0);
    const manifestJson = exported.stdout.toString("utf8").trim();
    expect(manifestJson).not.toContain(mlSeedB64);
    expect(manifestJson).not.toContain(c2spSeedB64);

    const dotenvRun = runCli(["--tier", "prod", "--format", "dotenv-web"]);
    expect(dotenvRun.exitCode).toBe(0);
    expect(dotenvRun.stdout.toString("utf8").trim()).toBe(
      `export BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON='${manifestJson}'`,
    );

    const verifyEnvRun = runCli(
      [
        "--tier",
        "prod",
        "--verify-env",
        "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON",
      ],
      { BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON: manifestJson },
    );
    expect(verifyEnvRun.exitCode).toBe(0);
    expect(verifyEnvRun.stdout.toString("utf8")).toContain(
      "Verified transparency trust manifest for 'transparency.tearleads.com/v1/prod'",
    );
    expect(verifyEnvRun.stdout.toString("utf8")).toContain(
      "genesis treeSize=0",
    );

    const tempDir = mkdtempSync(join(tmpdir(), "tl-export-manifest-"));
    try {
      const manifestFile = join(tempDir, "manifest.json");
      writeFileSync(manifestFile, manifestJson, "utf8");
      const verifyFileRun = runCli([
        "--tier",
        "prod",
        "--verify-file",
        manifestFile,
      ]);
      expect(verifyFileRun.exitCode).toBe(0);

      const driftedFile = join(tempDir, "drifted.json");
      const drifted = JSON.parse(manifestJson) as TransparencyTrustManifest;
      writeFileSync(
        driftedFile,
        serializeKeyingCanonicalJson({
          ...drifted,
          globalLog: { ...drifted.globalLog, requiredWitnesses: 4 },
        } as unknown as Parameters<typeof serializeKeyingCanonicalJson>[0]),
        "utf8",
      );
      const verifyFailRun = runCli([
        "--tier",
        "prod",
        "--verify-file",
        driftedFile,
      ]);
      expect(verifyFailRun.exitCode).not.toBe(0);
      const stderrText = verifyFailRun.stderr.toString("utf8");
      expect(stderrText).toContain("requiredWitnesses mismatch");
      expect(stderrText).not.toContain(mlSeedB64);
      expect(stderrText).not.toContain(c2spSeedB64);
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  });

  test("refuses implicit greenfield genesisAnchor for non-default cutover/DR logIds", () => {
    const rotatedLogId = "transparency.tearleads.com/v1/prod/r2";
    const rotatedEnv = createProdCliEnv(rotatedLogId);
    expect(() =>
      deriveTransparencyTrustManifestFromEnv(rotatedEnv, { tier: "prod" }),
    ).toThrow("explicit genesisAnchor");

    const explicitCutover = deriveTransparencyTrustManifestFromEnv(rotatedEnv, {
      genesisAnchor: {
        logRoot: "a".repeat(64),
        sourceCheckpoint: {
          breakGlassDr: true,
          logId: "transparency.tearleads.com/v1/prod",
          logRoot: "b".repeat(64),
          treeSize: 99,
        },
        treeSize: 42,
      },
      tier: "prod",
    });
    expect(() =>
      verifyClientManifestMatchesApiEnv(
        explicitCutover.manifestJson,
        rotatedEnv,
        { tier: "prod" },
      ),
    ).toThrow("explicit genesisAnchor");

    // Explicit greenfield (treeSize: 0) works when genuinely intentional.
    const explicitZero = deriveTransparencyTrustManifestFromEnv(rotatedEnv, {
      genesisAnchor: {
        logRoot:
          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        sourceCheckpoint: null,
        treeSize: 0,
      },
      tier: "prod",
    });
    expect(
      verifyClientManifestMatchesApiEnv(explicitZero.manifestJson, rotatedEnv, {
        genesisAnchor: explicitZero.manifest.globalLog.genesisAnchor,
        tier: "prod",
      }).genesisTreeSize,
    ).toBe(0);

    // Core-valid manifest with null c2spEd25519PublicKey reports specific C2SP drift.
    const defaultEnv = createProdCliEnv();
    const defaultDerived = deriveTransparencyTrustManifestFromEnv(defaultEnv, {
      tier: "prod",
    });
    expect(() =>
      verifyClientManifestMatchesApiEnv(
        serializeKeyingCanonicalJson({
          ...defaultDerived.manifest,
          globalLog: {
            ...defaultDerived.manifest.globalLog,
            c2spEd25519PublicKey: null,
          },
        } as unknown as Parameters<typeof serializeKeyingCanonicalJson>[0]),
        defaultEnv,
        { tier: "prod" },
      ),
    ).toThrow("globalLog.c2spEd25519PublicKey");
  });
});
