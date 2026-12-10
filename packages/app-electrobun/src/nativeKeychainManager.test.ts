import { describe, expect, test } from "bun:test";
import {
  type NativeKeychainBackend,
  NativeKeychainError,
} from "@tearleads/core/native";
import { NativeKeychainManager } from "./nativeKeychainManager";

function createMemoryKeychainBackend(): NativeKeychainBackend {
  const items = new Map<string, string>();
  return {
    delete(service, account) {
      return items.delete(`${service}\0${account}`);
    },
    get(service, account) {
      return items.get(`${service}\0${account}`) ?? null;
    },
    set(service, account, secret) {
      items.set(`${service}\0${account}`, secret);
    },
  };
}

describe("NativeKeychainManager", () => {
  test("probes availability and round-trips recovery passphrases", () => {
    const manager = new NativeKeychainManager({
      backend: createMemoryKeychainBackend(),
    });
    expect(manager.probeAvailable()).toBe(true);
    expect(manager.pickRecovery()).toEqual({ passphrase: null });

    expect(
      manager.saveRecovery({
        account: "identity-1",
        passphrase: "alpha beta gamma",
      }),
    ).toEqual({ outcome: "saved" });
    expect(manager.pickRecovery()).toEqual({ passphrase: "alpha beta gamma" });

    expect(
      manager.saveRecovery({
        account: "identity-2",
        passphrase: "delta epsilon zeta",
      }),
    ).toEqual({ outcome: "saved" });
    expect(manager.pickRecovery()).toEqual({
      passphrase: "delta epsilon zeta",
    });
  });

  test("degrades cleanly when OS keychain is unavailable or locked", () => {
    const unavailableBackend: NativeKeychainBackend = {
      delete() {
        throw new NativeKeychainError("unavailable", "No keychain");
      },
      get() {
        throw new NativeKeychainError("locked", "Keychain locked");
      },
      set() {
        throw new NativeKeychainError("unavailable", "No keychain");
      },
    };
    const manager = new NativeKeychainManager({ backend: unavailableBackend });

    expect(manager.probeAvailable()).toBe(false);
    expect(
      manager.saveRecovery({ account: "id-1", passphrase: "secret words" }),
    ).toEqual({ outcome: "unavailable" });
    expect(manager.pickRecovery()).toEqual({ passphrase: null });
  });
});
