import type {
  PasswordKeychain,
  PasswordKeychainSaveOutcome,
} from "app/host/AppHostConfig";
import { ELECTROBUN_NATIVE_KEYCHAIN_PATH } from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function parseKeychainResponse(value: unknown): object {
  if (typeof value !== "object" || value === null) {
    throw new Error("Native keychain bridge returned a malformed response.");
  }
  const ok = Reflect.get(value, "ok");
  if (ok === true) {
    return value;
  }
  const message = Reflect.get(value, "message");
  throw new Error(
    typeof message === "string" && message.length > 0
      ? message
      : "Native keychain request failed.",
  );
}

/**
 * Desktop `PasswordKeychain` backed by `@tearleads/core/native` OS keychain
 * calls in the Bun main process (macOS Security.framework / Linux Secret Service).
 */
export function createElectrobunNativePasswordKeychain(
  bridge: ElectrobunNativeBridgeClient,
): PasswordKeychain {
  return {
    async pick(): Promise<string | null> {
      const response = parseKeychainResponse(
        await bridge.postJson(ELECTROBUN_NATIVE_KEYCHAIN_PATH, {
          op: "pick-recovery",
        }),
      );
      const passphrase = Reflect.get(response, "passphrase");
      if (passphrase === null) {
        return null;
      }
      if (typeof passphrase === "string") {
        return passphrase;
      }
      throw new Error("Native keychain bridge returned an invalid passphrase.");
    },
    async save(entry): Promise<PasswordKeychainSaveOutcome> {
      const response = parseKeychainResponse(
        await bridge.postJson(ELECTROBUN_NATIVE_KEYCHAIN_PATH, {
          account: entry.account,
          op: "save-recovery",
          passphrase: entry.passphrase,
        }),
      );
      const outcome = Reflect.get(response, "outcome");
      if (outcome === "saved" || outcome === "unavailable") {
        return outcome;
      }
      throw new Error("Native keychain bridge returned an invalid outcome.");
    },
  };
}
