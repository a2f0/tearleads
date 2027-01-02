import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import * as engineWasmExports from "./engineWasm";
import * as coreRootExports from "./index";
import * as nativeExports from "./native";

describe("@tearleads/core root export surface", () => {
  test("exposes hardened wrappers instead of raw CSPRNG/invariant service factories", () => {
    const exportedNames = new Set(Object.keys(coreRootExports));

    // Services with host CSPRNG defaults or response invariants must only be
    // constructed through their hardened wrappers at the package root.
    for (const hardened of [
      "createEnvelopeClient",
      "createIdentityClient",
      "createPqcClient",
      "createTransparencyClient",
    ]) {
      expect(exportedNames.has(hardened)).toBe(true);
    }
    for (const blockedRaw of [
      "createEnvelopeServiceClient",
      "createIdentityServiceClient",
      "createPqcServiceClient",
      "createTransparencyServiceClient",
      "callCoreRpc",
    ]) {
      expect(exportedNames.has(blockedRaw)).toBe(false);
    }

    // Every other generated stateless service factory under src/generated/ must
    // be exported from the root entrypoint. Stateful engine services under
    // src/generated/tearleads/engine/ require the stateful engine transport
    // (not the stateless tearleads-wasm transport) and must stay off the root.
    const wrappedRawFactories = new Set([
      "createEnvelopeServiceClient",
      "createIdentityServiceClient",
      "createPqcServiceClient",
      "createTransparencyServiceClient",
    ]);
    const generatedFactories: string[] = [];
    const statefulEngineFactories: string[] = [];
    const engineGeneratedRoot = resolve(
      import.meta.dir,
      "generated/tearleads/engine",
    );
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith("_client.ts")) {
          const text = readFileSync(full, "utf8");
          const rel = relative(engineGeneratedRoot, full);
          const isEngine =
            rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
          for (const match of text.matchAll(
            /export function (create\w+ServiceClient)\(/g,
          )) {
            if (match[1]) {
              if (isEngine) {
                statefulEngineFactories.push(match[1]);
              } else {
                generatedFactories.push(match[1]);
              }
            }
          }
        }
      }
    };
    walk(resolve(import.meta.dir, "generated"));
    expect(generatedFactories.length).toBeGreaterThanOrEqual(19);
    expect(statefulEngineFactories.length).toBeGreaterThanOrEqual(4);
    for (const factory of generatedFactories) {
      if (wrappedRawFactories.has(factory)) {
        expect(exportedNames.has(factory)).toBe(false);
      } else {
        expect(exportedNames.has(factory)).toBe(true);
      }
    }
    for (const factory of statefulEngineFactories) {
      expect(exportedNames.has(factory)).toBe(false);
    }
  });

  test("keeps commercial billing out of OSS root, engine-wasm, and native export surfaces", () => {
    const forbidden = /billing|stripe|revenuecat/i;
    const fakeTransport = {
      coreVersion: () => "0.1.0",
      dispatch: () => new Uint8Array(),
    };
    const fakeAsyncTransport = {
      dispatch: async () => new Uint8Array(),
    };
    const clients = engineWasmExports.createEngineProtoClients(fakeTransport);
    const asyncClients =
      engineWasmExports.createAsyncEngineProtoClients(fakeAsyncTransport);
    const ossSurfaces = [
      coreRootExports,
      engineWasmExports,
      nativeExports,
      clients,
      asyncClients,
    ];
    for (const surface of ossSurfaces) {
      expect(
        Object.keys(surface).filter((name) => forbidden.test(name)),
      ).toEqual([]);
    }
  });
});
