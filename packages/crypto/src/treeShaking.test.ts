import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function bundleSource(
  entrySource: string,
  target: "browser" | "bun" = "browser",
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-crypto-treeshake-"));
  try {
    const entryPath = join(dir, "entry.ts");
    await Bun.write(entryPath, entrySource);
    const result = await Bun.build({
      entrypoints: [entryPath],
      external: ["@tearleads/core/wasm"],
      minify: false,
      target,
    });
    if (!result.success) {
      throw new AggregateError(result.logs, "Failed to bundle test entry");
    }
    const output = result.outputs[0];
    if (!output) {
      throw new Error("Expected bundled output");
    }
    return await output.text();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

describe("crypto tree-shaking", () => {
  test("pure exports from @tearleads/crypto drop all WASM clients and @tearleads/core/wasm", async () => {
    const bundled = await bundleSource(`
      import {
        bytesToHex,
        canonicalAuthOrigin,
        canonicalIdentityTrustDomain,
        compareCanonicalStrings,
        decodeIdentityLink,
        encodeIdentityLinkToken,
        hexToBytes,
        IDENTITY_LINK_PATH,
        IDENTITY_SEED_PHRASE_WORDS,
        isKeyingVerificationCode,
        KeyingVerificationError,
        ML_DSA87_PUBLIC_KEY_BYTES,
        ML_DSA87_SECRET_KEY_BYTES,
        ML_KEM1024_PUBLIC_KEY_BYTES,
        ML_KEM1024_SECRET_KEY_BYTES,
        toFingerprint,
        USER_DEVICE_PLATFORMS,
      } from "${join(import.meta.dir, "index.ts")}";

      export const pure = {
        bytesToHex,
        canonicalAuthOrigin,
        canonicalIdentityTrustDomain,
        compareCanonicalStrings,
        decodeIdentityLink,
        encodeIdentityLinkToken,
        hexToBytes,
        IDENTITY_LINK_PATH,
        IDENTITY_SEED_PHRASE_WORDS,
        isKeyingVerificationCode,
        KeyingVerificationError,
        ML_DSA87_PUBLIC_KEY_BYTES,
        ML_DSA87_SECRET_KEY_BYTES,
        ML_KEM1024_PUBLIC_KEY_BYTES,
        ML_KEM1024_SECRET_KEY_BYTES,
        toFingerprint,
        USER_DEVICE_PLATFORMS,
      };
    `);

    expect(bundled).not.toContain("@tearleads/core/wasm");
    expect(bundled).not.toContain("tearleads_wasm");
    expect(bundled).not.toContain("defaultCoreTransport");
    expect(bundled).not.toContain("createIdentityClient");
    expect(bundled).not.toContain("createPqcClient");
    expect(bundled).not.toContain("createCanonicalServiceClient");
    expect(bundled).not.toContain("createPrincipalKeyingServiceClient");
    expect(bundled).not.toContain("createContainerKeyingServiceClient");
    expect(bundled).not.toContain("createDocumentKeyingServiceClient");
    expect(bundled).not.toContain("createUserDeviceStateServiceClient");
    expect(bundled).not.toContain("createTransparencyServiceClient");
    expect(bundled).not.toContain("createEnvelopeClient");
    expect(bundled).not.toContain("createHashServiceClient");
  });

  test("sideEffects preserves bare imports of fastSignatures.testFixtures", async () => {
    const bundled = await bundleSource(
      `import "${join(import.meta.dir, "signing/fastSignatures.testFixtures.ts")}";\nexport const ok = true;\n`,
      "bun",
    );

    expect(bundled).toContain("TEARLEADS_TEST_FAST_SIGNATURES");
  });
});
