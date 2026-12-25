import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

  test("page-helper exports including >256 KiB sha256Hex run cleanly on @tearleads/core/page-wasm", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-crypto-page-wasm-"));
    try {
      const entryPath = join(dir, "entry.ts");
      const outPath = join(dir, "bundle.mjs");
      await Bun.write(
        entryPath,
        `import {
          bytesToHex,
          hmacSha256,
          normalizeIdentitySeedPhrase,
          parseDevicePairingToken,
          sha256Hex,
          userDeviceDescriptorRefusal,
          validateIdentitySeedPhrase,
        } from "${join(import.meta.dir, "index.ts")}";
        export {
          bytesToHex,
          hmacSha256,
          normalizeIdentitySeedPhrase,
          parseDevicePairingToken,
          sha256Hex,
          userDeviceDescriptorRefusal,
          validateIdentitySeedPhrase,
        };`,
      );
      const pageWasmPath = fileURLToPath(
        import.meta.resolve("@tearleads/core/page-wasm"),
      );
      const result = await Bun.build({
        entrypoints: [entryPath],
        format: "esm",
        minify: false,
        plugins: [
          {
            name: "alias-page-wasm",
            setup(build) {
              build.onResolve({ filter: /^@tearleads\/core\/wasm$/u }, () => ({
                path: pageWasmPath,
              }));
            },
          },
        ],
        target: "browser",
      });
      if (!result.success || !result.outputs[0]) {
        throw new AggregateError(result.logs, "Failed to bundle page helpers");
      }
      await Bun.write(outPath, await result.outputs[0].text());
      const mod = (await import(pathToFileURL(outPath).href)) as {
        bytesToHex: (bytes: Uint8Array) => string;
        hmacSha256: (key: Uint8Array, data: Uint8Array) => Uint8Array;
        normalizeIdentitySeedPhrase: (phrase: string) => string;
        parseDevicePairingToken: (raw: string) => unknown;
        sha256Hex: (data: Uint8Array) => string;
        userDeviceDescriptorRefusal: (descriptor: {
          os: unknown;
          platform: unknown;
        }) => unknown;
        validateIdentitySeedPhrase: (phrase: string) => boolean;
      };

      // Exercise > 256 KiB input so sha256Hex routes through streaming SHA-256.
      const largeInput = new Uint8Array(300 * 1024);
      largeInput.fill(0x5a);
      const expectedHex = mod.bytesToHex(
        new Uint8Array(await crypto.subtle.digest("SHA-256", largeInput)),
      );
      expect(mod.sha256Hex(largeInput)).toBe(expectedHex);
      expect(
        mod.hmacSha256(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])),
      ).toHaveLength(32);
      expect(mod.normalizeIdentitySeedPhrase("  Abandon  Art ")).toBe(
        "abandon art",
      );
      expect(mod.validateIdentitySeedPhrase("not valid")).toBe(false);
      expect(mod.parseDevicePairingToken("invalid")).toBeNull();
      expect(
        mod.userDeviceDescriptorRefusal({ os: "macOS", platform: "web" }),
      ).toBeNull();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
