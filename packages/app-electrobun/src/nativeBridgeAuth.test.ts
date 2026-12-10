import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import {
  createNativeBridgeToken,
  type NativeBridgeAuthPolicy,
  verifyLocalAppHostHeader,
  verifyNativeBridgeRequest,
} from "./nativeBridgeAuth";
import {
  createNativeBridgePreloadScript,
  ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_SQLITE_PATH,
  parseNativeBridgeConfig,
} from "./nativeBridgeProtocol";

const BASE_POLICY: NativeBridgeAuthPolicy = {
  allowedHost: "127.0.0.1:3002",
  allowedOrigin: "http://127.0.0.1:3002",
  token: createNativeBridgeToken(),
};

function makeBridgeRequest(overrides?: {
  readonly host?: string | null;
  readonly method?: string;
  readonly origin?: string | null;
  readonly token?: string | null;
}): Request {
  const headers = new Headers();
  const host =
    overrides && "host" in overrides ? overrides.host : BASE_POLICY.allowedHost;
  const origin =
    overrides && "origin" in overrides
      ? overrides.origin
      : BASE_POLICY.allowedOrigin;
  const token =
    overrides && "token" in overrides ? overrides.token : BASE_POLICY.token;
  if (host !== null && host !== undefined) {
    headers.set("host", host);
  }
  if (origin !== null && origin !== undefined) {
    headers.set("origin", origin);
  }
  if (token !== null && token !== undefined) {
    headers.set(ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER, token);
  }
  return new Request(`http://127.0.0.1:3002${ELECTROBUN_NATIVE_SQLITE_PATH}`, {
    headers,
    method: overrides?.method ?? "POST",
  });
}

describe("verifyNativeBridgeRequest", () => {
  test("accepts POST with matching Host, Origin, and token", () => {
    expect(verifyNativeBridgeRequest(makeBridgeRequest(), BASE_POLICY)).toEqual(
      { ok: true },
    );
  });

  test("rejects non-POST methods with 405", () => {
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ method: "GET" }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Method not allowed",
      ok: false,
      status: 405,
    });
  });

  test("rejects missing or mismatched Host header with 403", () => {
    expect(
      verifyNativeBridgeRequest(makeBridgeRequest({ host: null }), BASE_POLICY),
    ).toEqual({
      message: "Invalid bridge host",
      ok: false,
      status: 403,
    });
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ host: "evil.example:3002" }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge host",
      ok: false,
      status: 403,
    });
    expect(
      verifyLocalAppHostHeader(
        makeBridgeRequest({ host: "evil.example:3002", method: "GET" }),
        BASE_POLICY.allowedHost,
      ),
    ).toBe(false);
  });

  test("rejects missing or cross-origin Origin header with 403", () => {
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ origin: null }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge origin",
      ok: false,
      status: 403,
    });
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ origin: "http://evil.example" }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge origin",
      ok: false,
      status: 403,
    });
  });

  test("rejects missing, truncated, or wrong bridge token with 403", () => {
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ token: null }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge token",
      ok: false,
      status: 403,
    });
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ token: BASE_POLICY.token.slice(0, 16) }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge token",
      ok: false,
      status: 403,
    });
    const wrongToken = `${BASE_POLICY.token.slice(0, -1)}${BASE_POLICY.token.endsWith("a") ? "b" : "a"}`;
    expect(
      verifyNativeBridgeRequest(
        makeBridgeRequest({ token: wrongToken }),
        BASE_POLICY,
      ),
    ).toEqual({
      message: "Invalid bridge token",
      ok: false,
      status: 403,
    });
  });
});

describe("nativeBridgeProtocol preload injection", () => {
  test("installs frozen config only on the allowed loopback origin", () => {
    const config = {
      nativeKeystore: true,
      nativeStorage: true,
      token: createNativeBridgeToken(),
    };
    const script = createNativeBridgePreloadScript(
      config,
      "http://127.0.0.1:3002",
    );

    const trustedContext = vm.createContext({
      location: { origin: "http://127.0.0.1:3002" },
    });
    vm.runInContext(script, trustedContext);
    const installed = Reflect.get(
      trustedContext,
      ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
    );
    expect(parseNativeBridgeConfig(installed)).toEqual(config);
    expect(Object.isFrozen(installed)).toBe(true);

    const foreignContext = vm.createContext({
      location: { origin: "https://evil.example" },
    });
    vm.runInContext(script, foreignContext);
    expect(
      Reflect.get(foreignContext, ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY),
    ).toBeUndefined();
  });

  test("never embeds any bridge token in served renderer index.html", () => {
    const html = readFileSync(
      resolve(import.meta.dirname, "renderer/index.html"),
      "utf8",
    );
    expect(html).not.toContain(ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY);
    expect(html).not.toContain(ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER);
  });

  test("rejects malformed bridge tokens and origins", () => {
    expect(() =>
      createNativeBridgePreloadScript(
        { nativeKeystore: true, nativeStorage: true, token: "not-hex" },
        "http://127.0.0.1:3002",
      ),
    ).toThrow();
    expect(() =>
      createNativeBridgePreloadScript(
        {
          nativeKeystore: true,
          nativeStorage: true,
          token: createNativeBridgeToken(),
        },
        "https://evil.example",
      ),
    ).toThrow();
    expect(parseNativeBridgeConfig(null)).toBeNull();
    expect(
      parseNativeBridgeConfig({
        nativeKeystore: true,
        nativeStorage: true,
        token: "short",
      }),
    ).toBeNull();
    expect(
      parseNativeBridgeConfig({
        nativeStorage: true,
        token: createNativeBridgeToken(),
      }),
    ).toBeNull();
  });
});
