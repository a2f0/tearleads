import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import {
  nativeReleaseTargetPath,
  packageRoot,
  readNativeReleaseEnvironment,
  readNativeReleaseEnvironmentResult,
  recordValue,
  stagingTarget,
} from "./support/nativeReleaseSnapshot";

function rubyWordArray(source: string, constantName: string): string[] {
  const body = source.match(
    new RegExp(`${constantName} = %w\\[([\\s\\S]*?)\\]\\.freeze`),
  )?.[1];
  if (body === undefined) {
    throw new Error(`Could not find Ruby word array ${constantName}`);
  }
  return body.trim().split(/\s+/);
}

const DEFAULT_NULL_ENV_KEYS =
  "ANDROID_KEYSTORE_STORE_PASS SERVER_SECRET NATIVE_TEST_VALUE TEAM_ID VITE_REVENUECAT_ANDROID_API_KEY VITE_REVENUECAT_IOS_API_KEY VITE_REVENUECAT_SYNC_ENTITLEMENT VITE_TRANSPARENCY_TRUST_MANIFEST_JSON VITE_WS_URL".split(
    " ",
  );

function expectedEnv(
  overrides: Partial<Record<string, string | null>> = {},
): Record<string, string | null> {
  const base: Record<string, string | null> = {
    VITE_API_BASE_URL: "https://api-staging.tearleads.com",
  };
  for (const key of DEFAULT_NULL_ENV_KEYS) {
    base[key] = null;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) base[key] = value;
  }
  return base;
}

describe("native release environments", () => {
  test("classifies every declared Capacitor Vite environment name", async () => {
    const [declarations, targetSource] = await Promise.all([
      Bun.file(resolve(packageRoot, "src/vite-env.d.ts")).text(),
      Bun.file(nativeReleaseTargetPath).text(),
    ]);
    const declaredNames = [
      ...declarations.matchAll(/readonly (VITE_[A-Z0-9_]+)\?:/g),
    ].map((match) => {
      const name = match[1];
      if (name === undefined) {
        throw new Error("Vite environment declaration has no name");
      }
      return name;
    });
    const classifiedNames = [
      ...rubyWordArray(targetSource, "NATIVE_SHARED_VITE_ENV_NAMES"),
      ...rubyWordArray(targetSource, "NATIVE_STAGING_PLATFORM_VITE_ENV_NAMES"),
      ...rubyWordArray(targetSource, "NATIVE_RELEASE_MANAGED_VITE_ENV_NAMES"),
    ];

    expect(classifiedNames.sort()).toEqual(declaredNames.sort());
  });

  test("staging imports only its allowlisted native client settings", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "VITE_REVENUECAT_IOS_API_KEY=appl_root\nVITE_REVENUECAT_ANDROID_API_KEY=goog_root\nVITE_REVENUECAT_SYNC_ENTITLEMENT=sync\nVITE_WS_URL=wss://production.example\nTEAM_ID=root\nNATIVE_TEST_VALUE=root\n",
      "VITE_REVENUECAT_IOS_API_KEY=appl_staging\nVITE_REVENUECAT_ANDROID_API_KEY=goog_staging\nVITE_WS_URL=wss://staging.example\nNATIVE_TEST_VALUE=staging\nSERVER_SECRET=server-secret\n",
    );

    expect(snapshot).toEqual({
      ...stagingTarget,
      productionIosStoreKey: "appl_root",
      environment: expectedEnv({
        TEAM_ID: "root",
        VITE_REVENUECAT_ANDROID_API_KEY: "goog_staging",
        VITE_REVENUECAT_IOS_API_KEY: "appl_staging",
        VITE_REVENUECAT_SYNC_ENTITLEMENT: "sync",
      }),
    });
  });

  test("imports tier-scoped VITE_TRANSPARENCY_TRUST_MANIFEST_JSON without leaking production into staging", async () => {
    const mlDsaPk = Buffer.alloc(2592, 0x42).toString("base64");
    const witnessKey = () =>
      Buffer.from(
        generateKeyPairSync("ed25519")
          .publicKey.export({ type: "spki", format: "der" })
          .subarray(-32),
      ).toString("base64");
    const manifestFor = (tier: "staging" | "prod") => {
      const count = tier === "prod" ? 4 : 1;
      const witnesses = Array.from(
        { length: count },
        (_, i) =>
          `{"witnessId":"w${i + 1}.tearleads.com/v1","algorithm":"ed25519-cosignature-v1","publicKey":"${witnessKey()}"}`,
      ).join(",");
      return `{"version":1,"tier":"${tier}","globalLog":{"logId":"transparency.tearleads.com/v1/${tier}","logMlDsa87PublicKey":"${mlDsaPk}","c2spEd25519PublicKey":null,"genesisAnchor":{"treeSize":0,"logRoot":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","sourceCheckpoint":null},"witnesses":[${witnesses}],"requiredWitnesses":${tier === "prod" ? 3 : 1},"maxColludingFaults":${tier === "prod" ? 1 : 0}},"orgShards":{}}`;
    };
    const prodManifest = manifestFor("prod");
    const stagingManifest = manifestFor("staging");
    const prodShared = `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON='${prodManifest}'\n`;
    const stagingApp = `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON='${stagingManifest}'\n`;

    const stagingSnap = await readNativeReleaseEnvironment(
      prodShared,
      stagingApp,
    );
    expect(
      recordValue(
        stagingSnap.environment,
        "VITE_TRANSPARENCY_TRUST_MANIFEST_JSON",
      ),
    ).toBe(stagingManifest);

    const stagingWithoutAppOverride = await readNativeReleaseEnvironment(
      prodShared,
      "",
    );
    expect(
      recordValue(
        stagingWithoutAppOverride.environment,
        "VITE_TRANSPARENCY_TRUST_MANIFEST_JSON",
      ),
    ).toBeNull();

    const prodSnap = await readNativeReleaseEnvironment(
      prodShared,
      stagingApp,
      {},
      null,
    );
    expect(
      recordValue(
        prodSnap.environment,
        "VITE_TRANSPARENCY_TRUST_MANIFEST_JSON",
      ),
    ).toBe(prodManifest);

    // Cross-tier, truncated, and malformed manifests fail closed via Rust core.
    for (const [shared, app, tier, expectedError] of [
      [
        `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON='${stagingManifest}'\n`,
        "",
        null,
        'tier must be "prod"',
      ],
      [
        "",
        `VITE_TRANSPARENCY_TRUST_MANIFEST_JSON='{"version":1,"tier":"staging","globalLog":{"logId":"x"}}'\n`,
        "staging",
        "exact required keys",
      ],
      [
        "",
        "VITE_TRANSPARENCY_TRUST_MANIFEST_JSON={tier:staging}\n",
        "staging",
        "single quotes",
      ],
    ] as const) {
      await expect(
        readNativeReleaseEnvironment(shared, app, {}, tier),
      ).rejects.toThrow(expectedError);
    }
  });

  test("warns when staging's app.env contains ignored Vite settings", async () => {
    const result = await readNativeReleaseEnvironmentResult(
      "VITE_REVENUECAT_SYNC_ENTITLEMENT=sync\n",
      "VITE_WS_URL=wss://api-staging.tearleads.com/events\n",
    );

    expect(result.stderr).toContain(
      "Ignoring staging/app.env Vite settings for staging: VITE_WS_URL",
    );
    expect(recordValue(result.snapshot.environment, "VITE_WS_URL")).toBeNull();
  });

  test("explicit native release environment values beat dotenv files", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "VITE_REVENUECAT_IOS_API_KEY=appl_root\nVITE_REVENUECAT_ANDROID_API_KEY=goog_root\nTEAM_ID=root\n",
      "VITE_REVENUECAT_IOS_API_KEY=appl_staging\nVITE_REVENUECAT_ANDROID_API_KEY=goog_staging\nTEAM_ID=staging\n",
      {
        NATIVE_TEST_VALUE: "process",
        TEAM_ID: "process",
        VITE_REVENUECAT_IOS_API_KEY: "appl_process",
        VITE_WS_URL: "wss://api-staging.tearleads.com/events",
      },
    );

    expect(snapshot).toEqual({
      ...stagingTarget,
      productionIosStoreKey: "appl_root",
      environment: expectedEnv({
        NATIVE_TEST_VALUE: "process",
        TEAM_ID: "process",
        VITE_REVENUECAT_ANDROID_API_KEY: "goog_staging",
        VITE_REVENUECAT_IOS_API_KEY: "appl_process",
        VITE_WS_URL: "wss://api-staging.tearleads.com/events",
      }),
    });
  });

  test("accepts an independent production key baseline override", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "",
      "VITE_REVENUECAT_IOS_API_KEY=appl_staging\n",
      {
        NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_IOS_API_KEY:
          "appl_production_baseline",
      },
    );

    expect(snapshot.productionIosStoreKey).toBe("appl_production_baseline");
    expect(
      recordValue(snapshot.environment, "VITE_REVENUECAT_IOS_API_KEY"),
    ).toBe("appl_staging");
  });

  test("production supports an env-only key and independent baseline", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "",
      "",
      {
        NATIVE_RELEASE_PRODUCTION_VITE_REVENUECAT_IOS_API_KEY:
          "appl_production",
        VITE_REVENUECAT_IOS_API_KEY: "appl_production",
      },
      "production",
    );

    expect(snapshot.productionIosStoreKey).toBe("appl_production");
    expect(
      recordValue(snapshot.environment, "VITE_REVENUECAT_IOS_API_KEY"),
    ).toBe("appl_production");
  });

  test("staging drops production platform keys when staging omits them", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "VITE_REVENUECAT_IOS_API_KEY=appl_root\nVITE_REVENUECAT_ANDROID_API_KEY=goog_root\nTEAM_ID=root\n",
      "NATIVE_TEST_VALUE=staging\n",
    );

    expect(snapshot).toEqual({
      ...stagingTarget,
      productionIosStoreKey: "appl_root",
      environment: expectedEnv({ TEAM_ID: "root" }),
    });
  });

  test("staging can override the shared RevenueCat entitlement", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "VITE_REVENUECAT_SYNC_ENTITLEMENT=production-sync\n",
      "VITE_REVENUECAT_SYNC_ENTITLEMENT=staging-sync\n",
    );

    expect(snapshot).toEqual({
      ...stagingTarget,
      productionIosStoreKey: null,
      environment: expectedEnv({
        VITE_REVENUECAT_SYNC_ENTITLEMENT: "staging-sync",
      }),
    });
  });

  test("production keeps its default target and shared release environment", async () => {
    const snapshot = await readNativeReleaseEnvironment(
      "VITE_REVENUECAT_IOS_API_KEY=appl_root\nVITE_REVENUECAT_ANDROID_API_KEY=goog_root\nVITE_WS_URL=wss://api.tearleads.com/events\nTEAM_ID=root\nNATIVE_TEST_VALUE=root\n",
      "VITE_REVENUECAT_IOS_API_KEY=appl_staging\nSERVER_SECRET=server-secret\n",
      {},
      null,
    );

    const expectedProduction = {
      androidBuildVariant: "release",
      androidBuildVariantTask: "Release",
      appIdentifier: "com.tearleads.app",
      iosArchiveRelativePath: "output/Tearleads.xcarchive",
      iosConfiguration: "Release",
      iosScheme: "App",
      productionIosStoreKey: "appl_root",
      releaseAabRelativePath: "bundle/release/app-release.aab",
      releaseMappingRelativePath: "mapping/release/mapping.txt",
      releaseNativeDebugSymbolsRelativePath:
        "native-debug-symbols/release/native-debug-symbols.zip",
      environment: expectedEnv({
        TEAM_ID: "root",
        VITE_API_BASE_URL: "https://api.tearleads.com",
        VITE_REVENUECAT_ANDROID_API_KEY: "goog_root",
        VITE_REVENUECAT_IOS_API_KEY: "appl_root",
        VITE_WS_URL: "wss://api.tearleads.com/events",
      }),
    };
    expect(snapshot).toEqual(expectedProduction);
  });

  test("each tier reads its own shared.env against production's key baseline", async () => {
    const stagingShared =
      "TEAM_ID=staging-shared\nVITE_REVENUECAT_IOS_API_KEY=appl_staging_shared\n";
    const prodShared =
      "TEAM_ID=prod-shared\nVITE_REVENUECAT_IOS_API_KEY=appl_prod\n";
    const stagingApp = "VITE_REVENUECAT_IOS_API_KEY=appl_staging\n";

    for (const [tier, expected] of [
      [
        "staging",
        {
          TEAM_ID: "staging-shared",
          VITE_REVENUECAT_IOS_API_KEY: "appl_staging",
        },
      ],
      [
        "production",
        {
          SERVER_SECRET: null,
          NATIVE_TEST_VALUE: null,
          TEAM_ID: "prod-shared",
          VITE_REVENUECAT_IOS_API_KEY: "appl_prod",
        },
      ],
    ] as const) {
      const snapshot = await readNativeReleaseEnvironment(
        stagingShared,
        stagingApp,
        {},
        tier,
        prodShared,
      );
      expect(snapshot.productionIosStoreKey).toBe("appl_prod");
      expect(snapshot.environment).toMatchObject(expected);
    }
  });

  test("validates service URLs after dotenv and explicit values resolve", async () => {
    await expect(
      readNativeReleaseEnvironment(
        "VITE_WS_URL=wss://api-staging.tearleads.com/events\n",
        "",
        {},
        null,
      ),
    ).rejects.toThrow("VITE_WS_URL must use api.tearleads.com");

    await expect(
      readNativeReleaseEnvironment("", "", {
        VITE_API_BASE_URL: "https://api-staging.tearleads.com/v1",
        VITE_WS_URL: "wss://api-staging.tearleads.com/events",
      }),
    ).resolves.toMatchObject(stagingTarget);

    await expect(
      readNativeReleaseEnvironment("", "", {
        VITE_API_BASE_URL: "https://api-staging.tearleads.com",
        VITE_WS_URL: "wss://api.tearleads.com/events",
      }),
    ).rejects.toThrow("VITE_WS_URL must use api-staging.tearleads.com");

    await expect(
      readNativeReleaseEnvironment("", "", {
        VITE_API_BASE_URL: "http://api-staging.tearleads.com",
      }),
    ).rejects.toThrow("VITE_API_BASE_URL must use the https scheme");

    await expect(
      readNativeReleaseEnvironment("", "", {
        VITE_WS_URL: "ws://api-staging.tearleads.com/socket",
      }),
    ).rejects.toThrow("VITE_WS_URL must use the wss scheme");
  });
});
