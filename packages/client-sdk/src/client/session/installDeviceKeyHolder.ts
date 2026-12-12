import { attachSecretKeyRefresh } from "../../data/shared/unwrapSecretKeys";
import {
  type DeviceEncryptionKeyScope,
  EMPTY_SECRET_KEYS,
  initialUserEncryptionKeysState,
  sameEncryptionScope,
  transitionUserEncryptionKeys,
  type UserEncryptionKeysState,
} from "./installDeviceState";
import type { InstallDeviceKey } from "./sessionTypes";

/** The session a device key opened: its token, under one root identity. */
interface DeviceKeySession {
  readonly authToken: string | null;
  readonly rootFingerprint: string | null;
}

/**
 * The device key this install signs access events and write headers with, plus
 * the unwrapped user-key-epoch secret keys held for the active enrolled user.
 *
 * A sign-in adopts the key it signed in with as its session commits: a device
 * key the server accepted, or none for the root key. The key is held for that
 * session alone, and dropped once the session or the root identity is another.
 * So an install signs with its device key only in the session that key
 * opened, and with the root key before a sign-in found the install enrolled,
 * after sign-out, in a session the host restored, and after the server
 * refused the device key.
 *
 * An install with no root signing key is the exception: a session the host
 * restored for it is given its enrolled device key, the only key it could
 * sign with (see `createRestoredDeviceSigner`).
 */
export class InstallDeviceKeyHolder {
  private held: { key: InstallDeviceKey; session: DeviceKeySession } | null =
    null;
  private encryptionState: UserEncryptionKeysState =
    initialUserEncryptionKeysState();
  private keyRefresher:
    | ((scope: DeviceEncryptionKeyScope) => Promise<readonly Uint8Array[]>)
    | null = null;
  private lifecycleGeneration = 0;
  private readonly listeners = new Set<() => void>();

  private bindRefresh(
    keys: readonly Uint8Array[],
    scope: DeviceEncryptionKeyScope,
  ): void {
    const refresher = this.keyRefresher;
    if (!refresher) return;
    const generation = this.lifecycleGeneration;
    attachSecretKeyRefresh(keys, () =>
      this.lifecycleGeneration === generation
        ? refresher(scope)
        : Promise.resolve(EMPTY_SECRET_KEYS),
    );
  }

  setUserEncryptionKeyRefresher(
    refresher:
      | ((scope: DeviceEncryptionKeyScope) => Promise<readonly Uint8Array[]>)
      | null,
  ): void {
    this.keyRefresher = refresher;
    if (refresher && this.encryptionState.status === "enrolled") {
      this.bindRefresh(this.encryptionState.keys, this.encryptionState.scope);
    }
  }

  /**
   * Hears a key being forgotten or user encryption keys updating, so whatever
   * cached runtime crypto reads again.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private forget(): void {
    if (!this.held) return;
    this.held = null;
    this.notify();
  }

  adopt(key: InstallDeviceKey | null, session: DeviceKeySession): void {
    this.held = key ? { key, session } : null;
  }

  /**
   * Gives `session`, which the host restored, the install's enrolled device
   * key, unless a sign-in already gave it one. A disposed holder, and a
   * session with no token or no root identity, are given none.
   */
  adoptForRestoredSession(
    key: InstallDeviceKey,
    session: DeviceKeySession,
  ): void {
    if (
      this.encryptionState.status === "disposed" ||
      session.authToken === null ||
      session.rootFingerprint === null ||
      this.opened(session)
    ) {
      return;
    }
    this.held = { key, session };
    this.notify();
  }

  for(session: DeviceKeySession): InstallDeviceKey | null {
    return this.opened(session) ? (this.held?.key ?? null) : null;
  }

  adoptUserEncryptionKeys(
    keys: readonly Uint8Array[],
    scope: DeviceEncryptionKeyScope,
  ): void {
    const next = transitionUserEncryptionKeys(
      this.encryptionState,
      keys.length > 0
        ? { type: "adopt_enrolled", scope, keys }
        : { type: "mark_removed", scope },
    );
    if (next === this.encryptionState) return;
    if (next.status === "enrolled") {
      this.bindRefresh(next.keys, next.scope);
    }
    this.encryptionState = next;
    this.notify();
  }

  markUserEncryptionKeysUnenrolled(scope: DeviceEncryptionKeyScope): void {
    const next = transitionUserEncryptionKeys(this.encryptionState, {
      type: "mark_unenrolled",
      scope,
    });
    if (next === this.encryptionState) return;
    this.encryptionState = next;
    this.notify();
  }

  isUnenrolledFor(scope: DeviceEncryptionKeyScope): boolean {
    return (
      this.encryptionState.status === "unenrolled" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
    );
  }

  hasUserEncryptionKeysFor(scope: DeviceEncryptionKeyScope): boolean {
    return (
      this.encryptionState.status !== "unhydrated" &&
      this.encryptionState.status !== "disposed" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
    );
  }

  encryptionSecretKeysFor(
    scope: DeviceEncryptionKeyScope,
  ): readonly Uint8Array[] {
    return this.encryptionState.status === "enrolled" &&
      sameEncryptionScope(this.encryptionState.scope, scope)
      ? this.encryptionState.keys
      : EMPTY_SECRET_KEYS;
  }

  /** Forgets the key the session with `authToken` opened, if it holds it. */
  forgetSession(authToken: string | null): void {
    if (this.held?.session.authToken === authToken) this.forget();
  }

  /** Forgets keys that do not belong to `session` / `encryptionScope`. */
  keepOnlyFor(
    session: DeviceKeySession,
    encryptionScope?: DeviceEncryptionKeyScope | undefined,
  ): void {
    let changed = false;
    if (this.held && !this.opened(session)) {
      this.held = null;
      changed = true;
    }
    if (encryptionScope) {
      const next = transitionUserEncryptionKeys(this.encryptionState, {
        type: "set_scope",
        scope: encryptionScope,
      });
      if (next !== this.encryptionState) {
        this.encryptionState = next;
        changed = true;
      }
    }
    if (changed) this.notify();
  }

  /** Invalidates refresh callbacks on previously captured key snapshots. */
  invalidateRefreshers(): void {
    this.lifecycleGeneration += 1;
  }

  /** Drops held keys and invalidates in-flight adoptions until a new scope activates. */
  dispose(): void {
    this.lifecycleGeneration += 1;
    const next = transitionUserEncryptionKeys(this.encryptionState, {
      type: "dispose",
    });
    const changed = this.held !== null || next !== this.encryptionState;
    this.held = null;
    this.encryptionState = next;
    if (changed) this.notify();
  }

  private opened(session: DeviceKeySession): boolean {
    return (
      this.held !== null &&
      session.authToken !== null &&
      this.held.session.authToken === session.authToken &&
      this.held.session.rootFingerprint === session.rootFingerprint
    );
  }
}
