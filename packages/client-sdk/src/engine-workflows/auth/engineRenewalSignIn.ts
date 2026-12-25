import type { EngineShellSessionRenewalResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { signInRefusalOf, signInWithEngine } from "./engineAuthLoginHelpers";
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
  // The engine may still renew before this sign-in gets its turn. Both work:
  // the later one replaces the other, at the cost of one more sign-in.
  // Nobody asked for it, so it neither adds this install nor has a second factor.
  let data: Readonly<Record<string, unknown>>;
  try {
    data = await signInWithEngine({
      apiBaseUrl,
      client,
      isCurrent,
      tearleads,
      userId: previous.userId,
    });
  } catch (error: unknown) {
    if (!isCurrent()) {
      return null;
    }
    return { signInRefusal: signInRefusalOf(error), status: "refused" };
  }
  if (!isCurrent()) {
    return null;
  }
  const context = buildRenewedSessionContext(previous, data);
  return context ? { context, status: "renewed" } : { status: "refused" };
}
