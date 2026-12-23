import type { EngineShellSessionRenewalResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  resolveEngineLoginKey,
  runEngineRenewalLogin,
  settleEngineSignIn,
} from "./engineAuthLoginHelpers";
import {
  buildRenewedSessionContext,
  settleEngineRenewal,
} from "./engineSessionRenewal";

/**
 * Replaces the active session after the server refused it: collects the one the
 * Rust engine already renewed, or else signs in through it. Returns the replacement
 * session context so `EngineShellSession.renewExpired` can commit a `"renewal"`
 * without triggering a session-replacement boundary.
 */
export async function renewSessionViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Promise<EngineShellSessionRenewalResult | null> {
  const identitySnapshot = tearleads.identity.snapshot;
  const previous = tearleads.session.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const isCurrent = () =>
    sameSignIn() && tearleads.identity.snapshot === identitySnapshot;
  if (!previous.authToken) {
    return { status: "refused" };
  }
  // Signing in would revoke a renewal that this host has adopted meanwhile.
  const needsSignIn = () =>
    isCurrent() && tearleads.session.authToken === previous.authToken;
  const settledByEngine = await settleEngineRenewal(client, tearleads);
  if (!needsSignIn()) {
    return null;
  }
  if (settledByEngine) {
    return settledByEngine;
  }
  const keyResolution = await resolveEngineLoginKey(
    client,
    apiBaseUrl,
    tearleads,
    false,
  );
  if (!needsSignIn()) {
    return null;
  }
  if (keyResolution.mode === "refused") {
    return {
      signInRefusal:
        keyResolution.reason === "device_removed" ? "device_removed" : null,
      status: "refused",
    };
  }
  // The engine may still renew before this sign-in gets its turn. Both work:
  // the later one replaces the other, at the cost of one more sign-in.
  const login = await runEngineRenewalLogin({
    apiBaseUrl,
    client,
    identitySnapshot,
    keyResolution,
    twoFactorDeviceToken: previous.twoFactorDeviceToken,
  });
  if (!isCurrent()) {
    return null;
  }
  if (!login.ok) {
    return { signInRefusal: login.signInRefusal ?? null, status: "refused" };
  }
  const settled =
    keyResolution.mode === "root"
      ? await settleEngineSignIn({
          apiBaseUrl,
          client,
          data: login.data,
          identitySnapshot,
          isCurrent,
          tearleads,
        })
      : login;
  if (!isCurrent()) {
    return null;
  }
  if (!settled.ok) {
    return { signInRefusal: settled.signInRefusal, status: "refused" };
  }
  const context = buildRenewedSessionContext(previous, settled.data);
  return context ? { context, status: "renewed" } : { status: "refused" };
}
