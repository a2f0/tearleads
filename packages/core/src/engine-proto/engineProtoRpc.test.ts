import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  bindAsyncProtoMethods,
  bindSyncProtoMethods,
  createServiceRpcBinder,
  zeroizeBuffers,
} from "./engineProtoRpc";

describe("engineProtoRpc", () => {
  test("zeroizeBuffers overwrites every byte of every buffer with zero", () => {
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([9, 8]);
    zeroizeBuffers([first, second]);
    expect([...first]).toEqual([0, 0, 0, 0]);
    expect([...second]).toEqual([0, 0]);
  });

  test("bind preserves client receiver, forwards args to build/map, and isolates async build throws as rejections", async () => {
    const system = createServiceRpcBinder("system");
    const bindings = system.bind<{
      readonly version: (tag: string) => string;
      readonly migrateSchema: (fail: boolean) => number;
    }>()({
      migrateSchema: [
        (fail) => {
          if (fail) {
            throw new Error("invalid migrate input");
          }
          return {};
        },
        (res) => res.schemaVersion,
      ],
      version: system.rpc(
        "getVersion",
        (_tag: string) => ({}),
        (res, [tag]) => `${tag}:${res.version}`,
      ),
    });

    const syncClients = {
      system: {
        prefix: "sync-v",
        getVersion() {
          return {
            registeredKinds: [],
            schemaVersion: 1,
            tableCount: 1,
            version: `${this.prefix}1`,
          };
        },
        migrateSchema() {
          return { schemaVersion: 7, tableCount: 2 };
        },
      },
    } as unknown as Pick<EngineProtoClients, "system">;

    const asyncClients = {
      system: {
        prefix: "async-v",
        async getVersion() {
          await Promise.resolve();
          return {
            registeredKinds: [],
            schemaVersion: 1,
            tableCount: 1,
            version: `${this.prefix}2`,
          };
        },
        async migrateSchema() {
          await Promise.resolve();
          return { schemaVersion: 9, tableCount: 3 };
        },
      },
    } as unknown as Pick<AsyncEngineProtoClients, "system">;

    const syncMethods = bindSyncProtoMethods(syncClients, bindings);
    const asyncMethods = bindAsyncProtoMethods(asyncClients, bindings);

    expect(Object.keys(syncMethods).sort()).toEqual([
      "migrateSchema",
      "version",
    ]);
    expect(Object.keys(asyncMethods).sort()).toEqual([
      "migrateSchema",
      "version",
    ]);

    expect(syncMethods.version("a")).toBe("a:sync-v1");
    expect(await asyncMethods.version("b")).toBe("b:async-v2");
    expect(syncMethods.migrateSchema(false)).toBe(7);
    expect(await asyncMethods.migrateSchema(false)).toBe(9);

    expect(() => syncMethods.migrateSchema(true)).toThrow(
      "invalid migrate input",
    );
    const rejection = asyncMethods.migrateSchema(true);
    expect(rejection).toBeInstanceOf(Promise);
    await expect(rejection).rejects.toThrow("invalid migrate input");
  });

  test("secretRpc keeps secrets readable during RPC and zeroizes them on success and error", async () => {
    const identity = createServiceRpcBinder("identity");
    const createdSecrets: Uint8Array[] = [];
    const bindings = identity.bind<{
      readonly openIdentity: (secretByte: number) => string;
    }>()({
      openIdentity: identity.secretRpc(
        "openIdentity",
        (secretByte) => {
          const secret = new Uint8Array([secretByte, secretByte]);
          createdSecrets.push(secret);
          return {
            request: {
              keyPairs: {
                encapsulationPublicKey: new Uint8Array(),
                encapsulationSecretKey: secret,
                signingPublicKey: new Uint8Array(),
                signingSecretKey: new Uint8Array(),
              },
            },
            secrets: [secret],
          };
        },
        (res) => res.signingFingerprint,
      ),
    });

    const observed: number[] = [];
    const makeSyncClients = (shouldThrow: boolean) =>
      ({
        identity: {
          openIdentity(req: {
            readonly keyPairs?: { readonly encapsulationSecretKey: Uint8Array };
          }) {
            observed.push(req.keyPairs?.encapsulationSecretKey[0] ?? -1);
            if (shouldThrow) {
              throw new Error("sync refused");
            }
            return {
              encapsulationFingerprint: "enc",
              signingFingerprint: "sig-sync",
            };
          },
        },
      }) as unknown as Pick<EngineProtoClients, "identity">;

    const makeAsyncClients = (shouldThrow: boolean) =>
      ({
        identity: {
          async openIdentity(req: {
            readonly keyPairs?: { readonly encapsulationSecretKey: Uint8Array };
          }) {
            await Promise.resolve();
            observed.push(req.keyPairs?.encapsulationSecretKey[0] ?? -1);
            if (shouldThrow) {
              throw new Error("async refused");
            }
            return {
              encapsulationFingerprint: "enc",
              signingFingerprint: "sig-async",
            };
          },
        },
      }) as unknown as Pick<AsyncEngineProtoClients, "identity">;

    expect(
      bindSyncProtoMethods(makeSyncClients(false), bindings).openIdentity(42),
    ).toBe("sig-sync");
    expect(() =>
      bindSyncProtoMethods(makeSyncClients(true), bindings).openIdentity(43),
    ).toThrow("sync refused");
    expect(
      await bindAsyncProtoMethods(
        makeAsyncClients(false),
        bindings,
      ).openIdentity(44),
    ).toBe("sig-async");
    await expect(
      bindAsyncProtoMethods(makeAsyncClients(true), bindings).openIdentity(45),
    ).rejects.toThrow("async refused");

    expect(observed).toEqual([42, 43, 44, 45]);
    expect(createdSecrets).toHaveLength(4);
    for (const secret of createdSecrets) {
      expect([...secret]).toEqual([0, 0]);
    }
  });
});
