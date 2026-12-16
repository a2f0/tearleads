import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { authChallengeSigningBytes, sign } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { readEnrolledDeviceCryptoFromDb } from "./engineDeviceDb";
import type { EngineDeviceStorage } from "./engineDeviceTypes";

export async function isSessionRefreshRequiredResponse(
  response: Response,
): Promise<boolean> {
  if (response.status !== 401) return false;
  const ct = response.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof body === "object" &&
    body !== null &&
    Reflect.get(body, "code") === "session_refresh_required"
  );
}

export function withBearerHeader(
  init: RequestInit | undefined,
  token: string,
): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

function readNonEmptyJsonField(body: unknown, key: string): string | null {
  if (typeof body !== "object" || body === null) return null;
  const val = Reflect.get(body, key);
  return typeof val === "string" && val.length > 0 ? val : null;
}

function resolveRefreshSigner(
  storage: EngineDeviceStorage,
  shell: Tearleads,
  userId: string,
  canonicalOrigin: string,
): { readonly fingerprint: string; readonly privateKey: Uint8Array } | null {
  const dbCrypto = readEnrolledDeviceCryptoFromDb(
    storage.db,
    userId,
    canonicalOrigin,
  );
  if (dbCrypto.artifactSigner) {
    return {
      fingerprint: dbCrypto.artifactSigner.fingerprint,
      privateKey: dbCrypto.artifactSigner.privateKey,
    };
  }
  if (shell.identity.signingKeyPair && shell.identity.signingFingerprint) {
    return {
      fingerprint: shell.identity.signingFingerprint,
      privateKey: shell.identity.signingKeyPair.signingPrivateKey,
    };
  }
  return null;
}

export async function refreshAuthSessionToken(input: {
  readonly canonicalOrigin: string;
  readonly client: EngineClient;
  readonly isForegroundLoginActive?: () => boolean;
  readonly onSessionTokenUpdated: (token: string) => void;
  readonly proxyOrigin: string;
  readonly shell: Tearleads;
  readonly storage: EngineDeviceStorage;
}): Promise<string | null> {
  const {
    canonicalOrigin,
    client,
    isForegroundLoginActive,
    onSessionTokenUpdated,
    proxyOrigin,
    shell,
    storage,
  } = input;
  const session = shell.session.snapshot;
  const userId = session.userId;
  if (!session.isAuthenticated || !userId) return null;
  const sameSignIn = shell.session.captureSignIn();
  const clearExpiredSession = async () => {
    if (!sameSignIn() || isForegroundLoginActive?.()) return;
    shell.session.logout();
    await client
      .dispatch({ method: "syncLogout", revokeSession: false })
      .catch(() => undefined);
  };
  const signer = resolveRefreshSigner(storage, shell, userId, canonicalOrigin);
  if (!signer) return null;
  const challengeRes = await globalThis.fetch(`${proxyOrigin}/auth/challenge`, {
    body: JSON.stringify({ fingerprint: signer.fingerprint }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  if (!challengeRes.ok) {
    if (challengeRes.status === 404) await clearExpiredSession();
    return null;
  }
  const challengeHex = readNonEmptyJsonField(
    await challengeRes.json().catch(() => null),
    "challenge",
  );
  if (!challengeHex) return null;
  const sigBytes = sign(
    authChallengeSigningBytes({
      apiOrigin: canonicalOrigin,
      challengeHex,
      fingerprint: signer.fingerprint,
    }),
    signer.privateKey,
  );
  const verifyRes = await globalThis.fetch(`${proxyOrigin}/auth/verify`, {
    body: JSON.stringify({
      fingerprint: signer.fingerprint,
      signature: bytesToBase64(sigBytes),
      ...(session.twoFactorDeviceToken
        ? { twoFactorDeviceToken: session.twoFactorDeviceToken }
        : {}),
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  if (!verifyRes.ok) {
    if (verifyRes.status === 401 || verifyRes.status === 403) {
      await clearExpiredSession();
    }
    return null;
  }
  const nextToken = readNonEmptyJsonField(
    await verifyRes.json().catch(() => null),
    "token",
  );
  if (!nextToken) return null;
  shell.session.setAuthToken(nextToken);
  onSessionTokenUpdated(nextToken);
  void client
    .dispatch({
      method: "syncSetSession",
      session: { issuedAtMs: Date.now(), token: nextToken, userId },
    })
    .catch(() => undefined);
  return nextToken;
}
