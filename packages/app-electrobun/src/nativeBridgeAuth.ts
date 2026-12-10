import { randomBytes, timingSafeEqual } from "node:crypto";
import { ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER } from "./nativeBridgeProtocol";

export interface NativeBridgeAuthPolicy {
  readonly allowedHost: string;
  readonly allowedOrigin: string;
  readonly token: string;
}

export type NativeBridgeAuthResult =
  | { readonly ok: true }
  | {
      readonly message: string;
      readonly ok: false;
      readonly status: number;
    };

export function createNativeBridgeToken(): string {
  return randomBytes(32).toString("hex");
}

function tokensEqualConstantTime(provided: string, expected: string): boolean {
  const providedBytes = Buffer.from(provided, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (providedBytes.byteLength !== expectedBytes.byteLength) {
    return false;
  }
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Rejects DNS-rebinding requests whose `Host` header does not match the local
 * Electrobun app server (`127.0.0.1:<port>`).
 */
export function verifyLocalAppHostHeader(
  req: Request,
  allowedHost: string,
): boolean {
  return req.headers.get("host") === allowedHost;
}

/**
 * Enforces method, Host, Origin, and per-launch WebView preload token checks on
 * every local native bridge request. Because the token is injected exclusively
 * via Electrobun's native `BrowserWindow` preload (never served over HTTP),
 * unrelated local processes and cross-origin pages cannot invoke the bridge.
 */
export function verifyNativeBridgeRequest(
  req: Request,
  policy: NativeBridgeAuthPolicy,
): NativeBridgeAuthResult {
  if (req.method !== "POST") {
    return {
      message: "Method not allowed",
      ok: false,
      status: 405,
    };
  }

  if (!verifyLocalAppHostHeader(req, policy.allowedHost)) {
    return {
      message: "Invalid bridge host",
      ok: false,
      status: 403,
    };
  }

  const origin = req.headers.get("origin");
  if (origin !== policy.allowedOrigin) {
    return {
      message: "Invalid bridge origin",
      ok: false,
      status: 403,
    };
  }

  const token = req.headers.get(ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER);
  if (
    !token ||
    policy.token.length === 0 ||
    !tokensEqualConstantTime(token, policy.token)
  ) {
    return {
      message: "Invalid bridge token",
      ok: false,
      status: 403,
    };
  }

  return { ok: true };
}
