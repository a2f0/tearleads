import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createPinCodeWrappingKeyKeystore,
} from "@tearleads/client-sdk";
import {
  type NativeKeychainBackend,
  NativeKeychainError,
} from "@tearleads/core/native";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "./nativeBridgeProtocol";
import {
  ELECTROBUN_KEYSTORE_PROVIDER,
  ELECTROBUN_KEYSTORE_STATE_FILE,
  type NativeKeystoreAead,
  NativeKeystoreManager,
} from "./nativeKeystoreManager";
import { createElectrobunNativeKeystore } from "./renderer/electrobunNativeKeystore";
import { createElectrobunNativeBridgeClient } from "./renderer/nativeBridgeClient";

const NODE_AEAD: NativeKeystoreAead = {
  open({ aad, ciphertext, iv, key }) {
    const tag = ciphertext.subarray(ciphertext.byteLength - 16);
    const body = ciphertext.subarray(0, ciphertext.byteLength - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(body), decipher.final()]);
    const result = new Uint8Array(out.byteLength);
    result.set(out);
    return result;
  },
  seal({ aad, iv, key, plaintext }) {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(body.byteLength + tag.byteLength);
    out.set(body, 0);
    out.set(tag, body.byteLength);
    return out;
  },
};

function createStubKeychain() {
  const store = new Map<string, string>();
  let setCount = 0;
  let forcedError: NativeKeychainError | null = null;
  const backend: NativeKeychainBackend = {
    delete(service, account) {
      if (forcedError) throw forcedError;
      return store.delete(`${service}\0${account}`);
    },
    get(service, account) {
      if (forcedError) throw forcedError;
      return store.get(`${service}\0${account}`) ?? null;
    },
    set(service, account, secret) {
      if (forcedError) throw forcedError;
      setCount += 1;
      store.set(`${service}\0${account}`, secret);
    },
  };
  return {
    backend,
    get setCount() {
      return setCount;
    },
    setForcedError(err: NativeKeychainError | null) {
      forcedError = err;
    },
    store,
  };
}

describe("NativeKeystoreManager and Electrobun renderer keystore", () => {
  let rootDir = "";
  let token = "";
  let stubKeychain: ReturnType<typeof createStubKeychain>;
  let keystoreManager: NativeKeystoreManager;
  let handler: (req: Request) => Promise<Response | null>;
  let bridgeClient: ReturnType<typeof createElectrobunNativeBridgeClient>;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-keystore-"));
    token = createNativeBridgeToken();
    stubKeychain = createStubKeychain();
    keystoreManager = new NativeKeystoreManager({
      aead: NODE_AEAD,
      keychain: stubKeychain.backend,
      service: "com.tearleads.app.test.local-keyring",
      stateFilePath: join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE),
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager: null,
      keystoreManager,
      sqliteManager: null,
    });
    bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const res = await handler(
          new Request(`http://127.0.0.1:3002${path}`, { ...init, headers }),
        );
        if (!res) throw new Error(`Unhandled ${path}`);
        return res;
      },
    );
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  test("wraps and unwraps LocalKeyring sessions with OS keychain + PIN locking while keeping raw keys off the bridge", async () => {
    const scope = {
      accountId: "acct-1",
      namespace: "tearleads.local-identity:default",
      signingFingerprint: "fp-1",
    };
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const keystore = createElectrobunNativeKeystore(bridgeClient);
    const keyring = createLocalKeyring({ keystore, manifestStore });

    // Concurrent ensure calls converge onto a single keychain entry.
    const [h1, h2] = await Promise.all([
      keystore.getOrCreateWrappingKey(scope),
      keystore.getOrCreateWrappingKey(scope),
    ]);
    expect(h1).toEqual(h2);
    expect(h1.provider).toBe(ELECTROBUN_KEYSTORE_PROVIDER);
    expect(stubKeychain.setCount).toBe(1);
    expect(existsSync(join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE))).toBe(
      true,
    );

    const session = await keyring.getOrCreateSession(scope);
    expect(session.manifest.rootKeyEnvelope.provider).toBe(
      ELECTROBUN_KEYSTORE_PROVIDER,
    );
    const reopened = await createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient),
      manifestStore,
    }).loadSession(scope);
    expect(reopened?.sqliteKey).toBe(session.sqliteKey);
    expect(reopened?.blobStoreKey).toEqual(session.blobStoreKey);

    // Composes with PinCodeWrappingKeyKeystore seamlessly.
    const pinManifestStore = createMemoryLocalKeyringManifestStore();
    const pinKeystore = createPinCodeWrappingKeyKeystore({
      innerKeystore: createElectrobunNativeKeystore(bridgeClient),
      kdfIterations: 1000,
      pinCode: "824913",
    });
    const pinKeyring = createLocalKeyring({
      keystore: pinKeystore,
      manifestStore: pinManifestStore,
    });
    const pinSession = await pinKeyring.getOrCreateSession(scope);
    expect(pinSession.manifest.rootKeyEnvelope.provider).toBe("pin-code");

    const wrongPinKeyring = createLocalKeyring({
      keystore: createPinCodeWrappingKeyKeystore({
        innerKeystore: createElectrobunNativeKeystore(bridgeClient),
        kdfIterations: 1000,
        pinCode: "111111",
      }),
      manifestStore: pinManifestStore,
    });
    await expect(wrongPinKeyring.loadSession(scope)).rejects.toThrow(
      "PIN code is incorrect",
    );

    const unlockedPinSession = await createLocalKeyring({
      keystore: createPinCodeWrappingKeyKeystore({
        innerKeystore: createElectrobunNativeKeystore(bridgeClient),
        kdfIterations: 1000,
        pinCode: "824913",
      }),
      manifestStore: pinManifestStore,
    }).loadSession(scope);
    expect(unlockedPinSession?.sqliteKey).toBe(pinSession.sqliteKey);

    // Tampering with AAD/context fails decryption.
    const tampered = {
      ...session.manifest.rootKeyEnvelope,
      context: { ...session.manifest.rootKeyEnvelope.context },
    };
    await expect(
      keystore.unwrapSecret({
        context: { purpose: "sqlite", scope: session.scope },
        envelope: tampered,
      }),
    ).rejects.toThrow("context does not match");

    // deleteSession removes both manifest and wrapping key via 204 No Content.
    const deleteScope = { namespace: "tearleads.delete-via-bridge" };
    const toDelete = await keyring.getOrCreateSession(deleteScope);
    expect(stubKeychain.store.size).toBe(2);
    await keyring.deleteSession(deleteScope);
    expect(stubKeychain.store.size).toBe(1);
    expect(await keyring.loadSession(deleteScope)).toBeNull();
    toDelete.dispose();

    // Non-POST requests to keystore endpoints are rejected with 405.
    const getRes = await handler(
      new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH}`,
        {
          headers: {
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "GET",
        },
      ),
    );
    expect(getRes?.status).toBe(405);

    // Device reset wipe deletes all tracked OS keychain keys and marker file.
    await bridgeClient.wipeStorage();
    expect(stubKeychain.store.size).toBe(0);
    expect(existsSync(join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE))).toBe(
      false,
    );
    await expect(
      createLocalKeyring({
        keystore: createElectrobunNativeKeystore(bridgeClient),
        manifestStore,
      }).loadSession(scope),
    ).rejects.toThrow("Wrapping key is unavailable");

    session.dispose();
    reopened?.dispose();
    pinSession.dispose();
    unlockedPinSession?.dispose();
  });

  test("rejects malformed scopeHash/keyId, surfaces locked/unavailable errors as 503, and requires bridge auth", async () => {
    const authed = (path: string, body: unknown) =>
      handler(
        new Request(`http://127.0.0.1:3002${path}`, {
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "POST",
        }),
      );

    expect(
      (
        await authed(ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH, {
          scopeHash: "not-hex",
        })
      )?.status,
    ).toBe(400);
    expect(
      (
        await authed(ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH, {
          aadBase64: "",
          keyId: "arbitrary-account",
          plaintextBase64: "AAAA",
        })
      )?.status,
    ).toBe(400);
    expect(
      (
        await authed(ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH, {
          aadBase64: "",
          ciphertextBase64: "AAAAAAAAAAAAAAAAAAAAAA==",
          ivBase64: "AAAAAAAAAAAAAAAA",
          keyId: `electrobun-os-keychain:v1:${"a".repeat(64)}`,
        })
      )?.status,
    ).toBe(404);
    expect(
      (
        await authed(ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH, {
          scopeHash: "bad",
        })
      )?.status,
    ).toBe(400);

    stubKeychain.setForcedError(
      new NativeKeychainError("locked", "Keychain is locked"),
    );
    expect(
      (
        await authed(ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH, {
          scopeHash: "a".repeat(64),
        })
      )?.status,
    ).toBe(503);

    // Unauthenticated request rejected with 403.
    const unauthed = await handler(
      new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH}`,
        {
          body: JSON.stringify({ scopeHash: "a".repeat(64) }),
          headers: {
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
          },
          method: "POST",
        },
      ),
    );
    expect(unauthed?.status).toBe(403);
  });

  test("fails closed on ensure when the keystore state marker file is corrupt, while wipeAll recovers", async () => {
    const stateFilePath = join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE);
    await writeFile(stateFilePath, "{corrupt json", "utf8");
    const manager = new NativeKeystoreManager({
      aead: NODE_AEAD,
      keychain: stubKeychain.backend,
      service: "com.tearleads.app.test.local-keyring",
      stateFilePath,
    });
    await expect(manager.ensure("c".repeat(64))).rejects.toThrow(/corrupt/u);
    expect(stubKeychain.setCount).toBe(0);
    expect(await readFile(stateFilePath, "utf8")).toBe("{corrupt json");
    // Device reset must still succeed even if the state marker was corrupted.
    await manager.wipeAll();
    expect(existsSync(stateFilePath)).toBe(false);
  });

  test("rolls back state marker when keychain.set fails", async () => {
    const stateFilePath = join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE);
    const failingKeychain: NativeKeychainBackend = {
      delete: () => false,
      get: () => null,
      set: () => {
        throw new NativeKeychainError("locked", "Keychain locked on set");
      },
    };
    const manager = new NativeKeystoreManager({
      aead: NODE_AEAD,
      keychain: failingKeychain,
      service: "com.tearleads.app.test.local-keyring",
      stateFilePath,
    });
    await expect(manager.ensure("d".repeat(64))).rejects.toThrow("locked");
    expect(existsSync(stateFilePath)).toBe(false);
  });
});
