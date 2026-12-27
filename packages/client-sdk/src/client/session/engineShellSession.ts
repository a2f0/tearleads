import type { ApiClient } from "@tearleads/api-client";
import { createListenerSet } from "../../data/shared/listenerSet";
import type { Identity } from "../identity";
import {
  type AccountDeletionStatus,
  type DeleteAccountInput,
  type DeleteAccountResult,
  requestAccountDeletionStatus,
  requestDeleteAccount,
} from "./accountDeletion";
import {
  emptySessionSnapshot,
  hostSessionUpdate,
  mergeSessionContext,
  sessionSnapshotsEqual,
} from "./sessionContext";
import { SessionIdentityAcknowledgments } from "./sessionIdentityTrust";
import {
  type SessionTransition,
  sessionBoundary,
  sessionLifetime,
} from "./sessionLifetime";
import { userSessionsFromResponse } from "./sessionListing";
import {
  sessionDocumentContainerId,
  sessionNeedsLocalRoot,
} from "./sessionRootAuthority";
import type {
  Session,
  SessionContext,
  SessionListener,
  SessionSignInRefusal,
  SessionSnapshot,
  UserSession,
} from "./sessionTypes";

export type EngineShellSessionRenewalResult =
  | {
      readonly context: SessionContext;
      readonly status: "renewed";
    }
  | {
      readonly signInRefusal?: SessionSignInRefusal | undefined;
      readonly status: "refused";
    }
  /** The engine is still renewing, so the session stays as it is for now. */
  | { readonly status: "pending" };

export type EngineShellSessionRenewer =
  () => Promise<EngineShellSessionRenewalResult | null>;

function legacySessionMethodUnavailable(method: string): never {
  throw new Error(
    `Legacy Tearleads session.${method}() is unavailable in rust-engine mode; dispatch via EngineClient instead.`,
  );
}

/**
 * In-memory `Session` state holder for the Rust-engine app shell. Preserves
 * exact `SessionContext`, `captureSignIn`, `userIdAcknowledged`,
 * `deviceSignInRemoved`, `syncEnabled`, and session-boundary epoch rotation
 * semantics without pulling legacy SQLite or `@tearleads/loro` bootstrap code
 * into browser/host bundles.
 */
export class EngineShellSession implements Session {
  private readonly identityAcknowledgments =
    new SessionIdentityAcknowledgments();
  private readonly listeners = createListenerSet();
  private inFlightRenewal: Promise<boolean> | null = null;
  private syncEnabledValue = true;
  private snapshotValue = emptySessionSnapshot();

  constructor(
    private readonly dependencies: {
      readonly api: ApiClient;
      readonly identity: Identity;
      readonly onSessionExpired?: EngineShellSessionRenewer | undefined;
    },
  ) {}

  captureSignIn(purpose?: "restore"): () => boolean {
    return sessionLifetime(this).currentSignIn(purpose);
  }

  get authToken() {
    return this.snapshotValue.authToken;
  }
  get containerId() {
    return this.snapshotValue.containerId;
  }
  get documentContainerId() {
    return sessionDocumentContainerId(
      this.snapshotValue,
      this.dependencies.identity.snapshot.signingFingerprint,
    );
  }
  get needsLocalRoot() {
    return sessionNeedsLocalRoot(
      this.snapshotValue,
      this.dependencies.identity.snapshot.signingFingerprint,
    );
  }
  get defaultOrganizationId() {
    return this.snapshotValue.defaultOrganizationId;
  }
  get deviceSignInRemoved() {
    return this.snapshotValue.signInRefusal === "device_removed";
  }
  get isAuthenticated() {
    return this.snapshotValue.isAuthenticated;
  }
  get isRoot() {
    return this.snapshotValue.isRoot;
  }
  get organizationId() {
    return this.snapshotValue.organizationId;
  }
  get pendingInitialSignIn() {
    return this.snapshotValue.pendingInitialSignIn;
  }
  get snapshot() {
    return this.snapshotValue;
  }
  get syncEnabled() {
    return this.syncEnabledValue;
  }
  get userId() {
    return this.snapshotValue.userId;
  }
  get userIdAcknowledged(): boolean {
    return this.identityAcknowledgments.isAcknowledged(
      this.snapshotValue.userId,
      this.dependencies.identity.snapshot.signingFingerprint,
    );
  }

  boundUserId(): Promise<string | null> {
    return Promise.resolve(null);
  }

  bootstrapLocalRootContainer(): Promise<{
    containerId: string;
    created: boolean;
  }> {
    return Promise.reject(
      new Error(
        "Legacy Tearleads session.bootstrapLocalRootContainer() is unavailable in rust-engine mode; dispatch via EngineClient instead.",
      ),
    );
  }

  clearRemoteSyncState(): never {
    return legacySessionMethodUnavailable("clearRemoteSyncState");
  }

  createOrganization(): never {
    return legacySessionMethodUnavailable("createOrganization");
  }

  async listSessions(): Promise<UserSession[]> {
    return userSessionsFromResponse(await this.dependencies.api.listSessions());
  }

  async destroySession(sessionId: string): Promise<boolean> {
    return (
      (await this.dependencies.api.destroySession(sessionId))?.message === "ok"
    );
  }

  getAccountDeletionStatus(): Promise<AccountDeletionStatus> {
    return requestAccountDeletionStatus(this.dependencies.api);
  }

  async deleteAccount(
    input?: DeleteAccountInput,
  ): Promise<DeleteAccountResult> {
    const identitySnapshot = this.dependencies.identity.snapshot;
    const sameSignIn = this.captureSignIn();
    const result = await requestDeleteAccount(this.dependencies.api, input);
    if (
      this.dependencies.identity.snapshot === identitySnapshot &&
      sameSignIn()
    ) {
      this.logout();
    }
    return result;
  }

  login(): never {
    return legacySessionMethodUnavailable("login");
  }

  renewExpired = (): Promise<boolean> => {
    if (this.inFlightRenewal) {
      return this.inFlightRenewal;
    }
    const pending = this.runRenewal().finally(() => {
      if (this.inFlightRenewal === pending) {
        this.inFlightRenewal = null;
      }
    });
    this.inFlightRenewal = pending;
    return pending;
  };

  logout(): void {
    this.commitContext(
      {
        authToken: null,
        isAuthenticated: false,
        isRoot: false,
        pendingInitialSignIn: false,
        signInRefusal: null,
      },
      "boundary",
    );
  }

  async logoutRemote(
    onLocalLogout?: (current: () => boolean) => void | Promise<void>,
  ): Promise<boolean> {
    const identitySnapshot = this.dependencies.identity.snapshot;
    const lifetime = sessionLifetime(this);
    const revision = lifetime.signInRevision;
    try {
      if (!this.authToken) {
        return true;
      }
      const response = await this.dependencies.api.logout();
      return response?.message === "ok";
    } finally {
      const sameIdentity = () =>
        this.dependencies.identity.snapshot === identitySnapshot;
      const clearedHere =
        sameIdentity() && revision === lifetime.signInRevision;
      if (clearedHere) this.logout();
      const current = () =>
        sameIdentity() &&
        !this.isAuthenticated &&
        lifetime.signInRevision === revision + 1;
      if (onLocalLogout && current()) {
        await onLocalLogout(current);
      }
    }
  }

  registerIdentity(): never {
    return legacySessionMethodUnavailable("registerIdentity");
  }

  recoverPurgedOrganization(): never {
    return legacySessionMethodUnavailable("recoverPurgedOrganization");
  }

  setAuthToken(authToken: string | null): void {
    if (authToken === null) this.logout();
    else this.setSnapshot({ ...this.snapshotValue, authToken });
  }

  setContainerId(containerId: string | null): void {
    this.setSnapshot({ ...this.snapshotValue, containerId });
  }

  setContext(context: SessionContext): void {
    this.commitContext(...hostSessionUpdate(context));
  }

  setOrganizationId(organizationId: string | null): void {
    this.setSnapshot(
      mergeSessionContext(
        this.snapshotValue,
        { organizationId },
        this.dependencies.identity.snapshot.signingFingerprint,
      ),
    );
  }

  setSyncEnabled(enabled: boolean): void {
    if (this.syncEnabledValue === enabled) {
      return;
    }
    this.syncEnabledValue = enabled;
    this.listeners.notify();
  }

  setUserId(userId: string | null): void {
    this.setSnapshot(
      mergeSessionContext(
        this.snapshotValue,
        { userId },
        this.dependencies.identity.snapshot.signingFingerprint,
      ),
    );
  }

  subscribe = (listener: SessionListener): (() => void) =>
    this.listeners.subscribe(listener);

  private async runRenewal(): Promise<boolean> {
    const identitySnapshot = this.dependencies.identity.snapshot;
    const snapshotAtStart = this.snapshotValue;
    const sameSignIn = this.captureSignIn();
    const isCurrent = () =>
      sameSignIn() && this.dependencies.identity.snapshot === identitySnapshot;
    const hasIdentity =
      identitySnapshot.rootIdentity !== null ||
      identitySnapshot.signingKeyPair !== null;
    if (!snapshotAtStart.authToken || !hasIdentity) {
      this.clearRenewalRefused();
      return false;
    }
    const renewer = this.dependencies.onSessionExpired;
    if (!renewer) {
      this.clearRenewalRefused();
      return false;
    }
    const outcome = await renewer().catch(() => null);
    if (!isCurrent()) {
      return false;
    }
    // The host's own sign-in came last, so it wins over an adopted renewal.
    if (
      outcome?.status === "renewed" &&
      this.commitRenewal(snapshotAtStart, outcome.context)
    ) {
      return true;
    }
    if (this.authToken !== snapshotAtStart.authToken) {
      // The outcome is about a session that was replaced meanwhile. Only an
      // adopted renewal continues it; any other token ends its requests.
      return sessionLifetime(this).lastRenewal?.authToken === this.authToken;
    }
    if (outcome?.status !== "pending") {
      this.clearRenewalRefused(
        outcome?.status === "refused" ? outcome.signInRefusal : null,
      );
    }
    return false;
  }

  adoptRenewal(replacedToken: string, renewed: SessionContext): boolean {
    return (
      this.authToken === replacedToken &&
      this.commitRenewal(this.snapshotValue, renewed)
    );
  }

  /** Replaces `previous` in place, unless `context` is not its renewal. */
  private commitRenewal(
    previous: SessionSnapshot,
    context: SessionContext,
  ): boolean {
    const { authToken, userId } = context;
    if (
      typeof authToken !== "string" ||
      authToken.length === 0 ||
      authToken === previous.authToken ||
      (previous.userId !== null &&
        userId !== undefined &&
        userId !== previous.userId)
    ) {
      return false;
    }
    this.commitContext(
      { ...context, authToken, isAuthenticated: true, signInRefusal: null },
      "renewal",
    );
    return true;
  }

  private clearRenewalRefused(
    signInRefusal: SessionSignInRefusal = null,
  ): void {
    this.commitContext(
      {
        authToken: null,
        isAuthenticated: false,
        isRoot: false,
        pendingInitialSignIn: false,
        signInRefusal,
      },
      "renewal-refused",
    );
  }

  private commitContext(
    context: SessionContext,
    kind?: SessionTransition,
  ): void {
    const wasAcknowledged = this.userIdAcknowledged;
    this.identityAcknowledgments.remember(
      context.userId,
      this.dependencies.identity.snapshot.signingFingerprint,
    );
    const previous = this.snapshotValue;
    this.setSnapshot(
      mergeSessionContext(
        previous,
        context,
        this.dependencies.identity.snapshot.signingFingerprint,
      ),
      kind,
    );
    if (
      this.snapshotValue === previous &&
      wasAcknowledged !== this.userIdAcknowledged
    ) {
      this.listeners.notify();
    }
  }

  private setSnapshot(next: SessionSnapshot, kind?: SessionTransition): void {
    const previous = this.snapshotValue;
    const lifetime = sessionLifetime(this);
    const boundary = sessionBoundary(previous, next, kind);
    const retired =
      boundary &&
      lifetime.transition(
        previous.isAuthenticated || previous.authToken !== null,
        next.isAuthenticated,
      );
    if (boundary) {
      this.inFlightRenewal = null;
    }
    if (boundary || previous.authToken !== next.authToken) {
      this.dependencies.api.setAuthToken(next.authToken, {
        boundary,
        renewed: kind === "renewal",
      });
      lifetime.lastRenewal = kind === "renewal" ? next : null;
    }
    if (!retired && sessionSnapshotsEqual(previous, next)) {
      // It shows nothing new, but it ends a sign-in that was still under way.
      if (boundary) this.listeners.notify();
      return;
    }
    this.snapshotValue = next;
    if (retired) lifetime.onBoundary?.();
    this.listeners.notify();
  }
}
