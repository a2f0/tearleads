import { describe, expect, test } from "bun:test";
import {
  createNativeBridgeToken,
  type NativeBridgeAuthPolicy,
  verifyNativeBridgeRequest,
} from "./nativeBridgeAuth";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_SQLITE_PATH,
  injectNativeBridgeConfigIntoHtml,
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

describe("nativeBridgeProtocol meta serialization", () => {
  test("injects an HTML-escaped meta tag into head and round-trips config", () => {
    const config = {
      nativeKeychain: true,
      nativeStorage: true,
      token: createNativeBridgeToken(),
    };
    const html = "<html><head><title>App</title></head><body></body></html>";
    const injected = injectNativeBridgeConfigIntoHtml(html, config);
    expect(injected).not.toContain("<script");
    const match = /content="([^"]+)"/u.exec(injected);
    expect(match?.[1]).toBeDefined();
    const unescaped = (match?.[1] ?? "")
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    expect(parseNativeBridgeConfig(unescaped)).toEqual(config);
  });

  test("rejects malformed or incomplete bridge config payloads", () => {
    expect(parseNativeBridgeConfig(null)).toBeNull();
    expect(parseNativeBridgeConfig("not-json")).toBeNull();
    expect(
      parseNativeBridgeConfig(
        JSON.stringify({
          nativeKeychain: false,
          nativeStorage: true,
          token: "",
        }),
      ),
    ).toBeNull();
    expect(
      parseNativeBridgeConfig(
        JSON.stringify({ nativeStorage: "yes", token: "abc" }),
      ),
    ).toBeNull();
  });
});
