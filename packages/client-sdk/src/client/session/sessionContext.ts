import { restoreSessionRoots } from "./sessionRootAuthority";
import type {
  SessionContext,
  SessionRegistrationResult,
  SessionSnapshot,
} from "./sessionTypes";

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

export function mergeSessionContext(
  previous: SessionSnapshot,
  context: SessionContext,
  signingFingerprint: string | null,
): SessionSnapshot {
  const userId = mergedUserId(previous, context);
  const rootAcknowledgments = restoreSessionRoots(
    previous.rootAcknowledgments,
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
    defaultOrganizationId:
      "defaultOrganizationId" in context
        ? (context.defaultOrganizationId ?? null)
        : previous.defaultOrganizationId,
    isAuthenticated,
    isRoot: "isRoot" in context ? (context.isRoot ?? false) : previous.isRoot,
    organizationId:
      "organizationId" in context
        ? (context.organizationId ?? null)
        : previous.organizationId,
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
    isRoot: false,
    organizationId: null,
    pendingInitialSignIn: false,
    signInRefusal: null,
    twoFactorDeviceToken: null,
    userId: null,
  };
}

export function registrationSessionResult(input: {
  readonly challenge: string;
  readonly rootContainerId: string;
  readonly organizationId: string;
  readonly userId: string;
}): SessionRegistrationResult {
  return {
    challenge: input.challenge,
    containerId: input.rootContainerId,
    organizationId: input.organizationId,
    userId: input.userId,
  };
}
