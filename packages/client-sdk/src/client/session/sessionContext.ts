import {
  restoreSessionRoots,
  takeEngineRootAcknowledgments,
} from "./sessionRootAuthority";
import type { SessionContext, SessionSnapshot } from "./sessionTypes";

function mergedUserId(
  previous: SessionSnapshot,
  context: SessionContext,
): SessionSnapshot["userId"] {
  return "userId" in context ? (context.userId ?? null) : previous.userId;
}

export function hostSessionUpdate(
  context: SessionContext,
): [SessionContext, "boundary"?] {
  if (
    ("isAuthenticated" in context && !context.isAuthenticated) ||
    ("authToken" in context && typeof context.authToken !== "string")
  )
    return [
      {
        ...context,
        authToken: null,
        isAuthenticated: false,
        isRoot: false,
        pendingInitialSignIn: context.pendingInitialSignIn ?? false,
      },
      "boundary",
    ];
  if (context.isAuthenticated === true && typeof context.authToken === "string")
    return [context, "boundary"];
  return [context];
}

function mergedPendingInitialSignIn(
  previous: SessionSnapshot,
  context: SessionContext,
  isAuthenticated: boolean,
  userId: string | null,
): boolean {
  if (isAuthenticated || userId === null) return false;
  if ("pendingInitialSignIn" in context) {
    return context.pendingInitialSignIn === true;
  }
  return previous.pendingInitialSignIn;
}

function mergedSignInRefusal(
  previous: SessionSnapshot,
  context: SessionContext,
  isAuthenticated: boolean,
): SessionSnapshot["signInRefusal"] {
  if (isAuthenticated) return null;
  if ("signInRefusal" in context) return context.signInRefusal ?? null;
  return previous.signInRefusal;
}

/**
 * The engine answers for one user and one organization. Once the session has
 * another, its answer no longer counts, and above all not an answer of "none".
 */
function mergedLocalRoot(
  previous: SessionSnapshot,
  context: SessionContext,
  next: Pick<
    SessionSnapshot,
    "defaultOrganizationId" | "organizationId" | "userId"
  >,
): SessionSnapshot["localRoot"] {
  if ("localRoot" in context) return context.localRoot ?? null;
  return next.userId === previous.userId &&
    next.organizationId === previous.organizationId &&
    next.defaultOrganizationId === previous.defaultOrganizationId
    ? previous.localRoot
    : null;
}

function localRootsEqual(
  previous: SessionSnapshot["localRoot"],
  next: SessionSnapshot["localRoot"],
): boolean {
  return (
    previous?.containerId === next?.containerId &&
    previous?.signingFingerprint === next?.signingFingerprint
  );
}

export function mergeSessionContext(
  previous: SessionSnapshot,
  context: SessionContext,
  signingFingerprint: string | null,
): SessionSnapshot {
  const userId = mergedUserId(previous, context);
  const defaultOrganizationId =
    "defaultOrganizationId" in context
      ? (context.defaultOrganizationId ?? null)
      : previous.defaultOrganizationId;
  const organizationId =
    "organizationId" in context
      ? (context.organizationId ?? null)
      : previous.organizationId;
  const rootAcknowledgments = restoreSessionRoots(
    takeEngineRootAcknowledgments(context) ?? previous.rootAcknowledgments,
    context.rootAcknowledgments,
    signingFingerprint,
    userId,
  );
  const isAuthenticated =
    "isAuthenticated" in context
      ? (context.isAuthenticated ?? false)
      : previous.isAuthenticated;
  return {
    rootAcknowledgments,
    authToken:
      "authToken" in context ? (context.authToken ?? null) : previous.authToken,
    containerId:
      "containerId" in context
        ? (context.containerId ?? null)
        : previous.containerId,
    defaultOrganizationId,
    isAuthenticated,
    localRoot: mergedLocalRoot(previous, context, {
      defaultOrganizationId,
      organizationId,
      userId,
    }),
    isRoot: "isRoot" in context ? (context.isRoot ?? false) : previous.isRoot,
    organizationId,
    pendingInitialSignIn: mergedPendingInitialSignIn(
      previous,
      context,
      isAuthenticated,
      userId,
    ),
    signInRefusal: mergedSignInRefusal(previous, context, isAuthenticated),
    twoFactorDeviceToken:
      "twoFactorDeviceToken" in context
        ? (context.twoFactorDeviceToken ?? null)
        : previous.twoFactorDeviceToken,
    userId,
  };
}

export function sessionSnapshotsEqual(
  previous: SessionSnapshot,
  next: SessionSnapshot,
): boolean {
  return (
    previous.rootAcknowledgments === next.rootAcknowledgments &&
    previous.authToken === next.authToken &&
    previous.containerId === next.containerId &&
    localRootsEqual(previous.localRoot, next.localRoot) &&
    previous.defaultOrganizationId === next.defaultOrganizationId &&
    previous.isAuthenticated === next.isAuthenticated &&
    previous.isRoot === next.isRoot &&
    previous.organizationId === next.organizationId &&
    previous.pendingInitialSignIn === next.pendingInitialSignIn &&
    previous.signInRefusal === next.signInRefusal &&
    previous.twoFactorDeviceToken === next.twoFactorDeviceToken &&
    previous.userId === next.userId
  );
}

export function emptySessionSnapshot(): SessionSnapshot {
  return {
    rootAcknowledgments: [],
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    localRoot: null,
    isRoot: false,
    organizationId: null,
    pendingInitialSignIn: false,
    signInRefusal: null,
    twoFactorDeviceToken: null,
    userId: null,
  };
}
