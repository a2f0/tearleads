import { KeyingVerificationError } from "@tearleads/crypto";
import type { SessionContext, SessionSnapshot } from "./sessionTypes";

type RootAcknowledgments = SessionSnapshot["rootAcknowledgments"];
type RootAcknowledgment = RootAcknowledgments[number];

/**
 * Only the encrypted host restore may supply previously acknowledged roots. The
 * engine has to confirm them again.
 */
export function restoreSessionRoots(
  known: RootAcknowledgments,
  restored: RootAcknowledgments | undefined,
  signingFingerprint: string | null,
  userId: string | null,
): RootAcknowledgments {
  const matches = (entry: RootAcknowledgment) =>
    userId !== null &&
    signingFingerprint !== null &&
    sameActor(entry, { signingFingerprint, userId });
  if (restored) {
    if (
      !restored.every(matches) ||
      new Set(restored.map((entry) => entry.organizationId)).size !==
        restored.length
    ) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Restored roots differ from the active identity",
      );
    }
    return restored.map(({ confirmed: _, ...entry }) => entry);
  }
  return known.every(matches) ? known : known.filter(matches);
}

function sameActor(
  left: Pick<RootAcknowledgment, "signingFingerprint" | "userId">,
  right: Pick<RootAcknowledgment, "signingFingerprint" | "userId">,
): boolean {
  return (
    left.signingFingerprint === right.signingFingerprint &&
    left.userId === right.userId
  );
}

/**
 * Records the root the engine verified for an organization. The engine's
 * answer always wins; `contradicted` names a stored root that differs from it.
 * Without a verified root the stored one stays, unconfirmed, so that nothing is
 * created in it.
 */
export function acknowledgeSessionRoot(
  known: RootAcknowledgments,
  verified: Omit<RootAcknowledgment, "confirmed">,
): {
  readonly contradicted: string | null;
  readonly rootAcknowledgments: RootAcknowledgments;
} {
  // The identity can change before the session does.
  const own = known.every((entry) => sameActor(entry, verified))
    ? known
    : known.filter((entry) => sameActor(entry, verified));
  const previous = own.find(
    (entry) => entry.organizationId === verified.organizationId,
  );
  const unchanged = { contradicted: null, rootAcknowledgments: own };
  if (verified.rootContainerId === null) {
    if (!previous?.confirmed) return unchanged;
    const { confirmed: _, ...unconfirmed } = previous;
    return {
      contradicted: null,
      rootAcknowledgments: own.map((entry) =>
        entry === previous ? unconfirmed : entry,
      ),
    };
  }
  const same = previous?.rootContainerId === verified.rootContainerId;
  if (same && previous.confirmed) return unchanged;
  return {
    contradicted: same ? null : (previous?.rootContainerId ?? null),
    rootAcknowledgments: [
      ...own.filter((entry) => entry !== previous),
      { ...verified, confirmed: true },
    ],
  };
}

/** The selected organization's root, once the engine has confirmed it. */
export function acknowledgedSessionRoot(
  snapshot: SessionSnapshot,
  signingFingerprint: string | null,
): string | null {
  return (
    snapshot.rootAcknowledgments.find(
      (entry) =>
        entry.confirmed === true &&
        entry.signingFingerprint === signingFingerprint &&
        entry.userId === snapshot.userId &&
        entry.organizationId === snapshot.organizationId,
    )?.rootContainerId ?? null
  );
}

/**
 * Whether the engine still has to be asked: it has not answered for this
 * identity, or a stored root of the selected organization is not confirmed.
 */
export function sessionRootsAreUnanswered(
  snapshot: SessionSnapshot,
  signingFingerprint: string,
): boolean {
  return (
    snapshot.localRoot?.signingFingerprint !== signingFingerprint ||
    snapshot.rootAcknowledgments.some(
      (entry) =>
        entry.organizationId === snapshot.organizationId && !entry.confirmed,
    )
  );
}

/** Whether what is made on this device before a sign-in belongs here. */
export function ownsSelectedOrganization(
  snapshot: Pick<SessionSnapshot, "defaultOrganizationId" | "organizationId">,
): boolean {
  return (
    snapshot.organizationId === null ||
    snapshot.organizationId === snapshot.defaultOrganizationId
  );
}

/** The root made on this device before it belonged to an organization. */
export function localSessionRoot(
  snapshot: SessionSnapshot,
  signingFingerprint: string | null,
): string | null {
  return signingFingerprint !== null &&
    snapshot.localRoot?.signingFingerprint === signingFingerprint
    ? snapshot.localRoot.containerId
    : null;
}

/**
 * Where new documents and system folders go: the acknowledged root of the
 * selected organization or, in the user's own organization, the root made on
 * this device, which is folded into the acknowledged one later. Null until
 * either is known. The selected folder never takes part.
 */
export function sessionDocumentContainerId(
  snapshot: SessionSnapshot,
  signingFingerprint: string | null,
): string | null {
  return (
    acknowledgedSessionRoot(snapshot, signingFingerprint) ??
    (ownsSelectedOrganization(snapshot)
      ? localSessionRoot(snapshot, signingFingerprint)
      : null)
  );
}

const engineConfirmedRoots = new WeakMap<SessionContext, RootAcknowledgments>();

/**
 * Package-internal accessor for `mergeSessionContext`: only contexts created
 * by `sessionRootsContext` carry engine-confirmed root acknowledgments.
 */
export function takeEngineRootAcknowledgments(
  context: SessionContext,
): RootAcknowledgments | undefined {
  return engineConfirmedRoots.get(context);
}

/**
 * The session with `roots` in it. It shows the root that documents go to: the
 * selected folder is always a root of the selected organization.
 */
export function sessionRootsContext(
  snapshot: SessionSnapshot,
  roots: {
    readonly localRoot: NonNullable<SessionSnapshot["localRoot"]>;
    readonly rootAcknowledgments?: RootAcknowledgments;
  },
): SessionContext {
  const { localRoot, rootAcknowledgments } = roots;
  const selected = sessionDocumentContainerId(
    { ...snapshot, ...roots },
    localRoot.signingFingerprint,
  );
  const context: SessionContext = {
    localRoot,
    ...(selected === null ? {} : { containerId: selected }),
  };
  if (rootAcknowledgments) {
    engineConfirmedRoots.set(context, rootAcknowledgments);
  }
  return context;
}

/**
 * Whether the engine answered that this device has no root to write to, so
 * that a local one has to be made.
 */
export function sessionNeedsLocalRoot(
  snapshot: SessionSnapshot,
  signingFingerprint: string | null,
): boolean {
  return (
    signingFingerprint !== null &&
    snapshot.localRoot?.signingFingerprint === signingFingerprint &&
    ownsSelectedOrganization(snapshot) &&
    sessionDocumentContainerId(snapshot, signingFingerprint) === null
  );
}
