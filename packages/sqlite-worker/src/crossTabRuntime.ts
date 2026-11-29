import type { WorkerLike } from "./client";
import {
  admitLocalClientRequest,
  assertLocalClientConnected,
  createLocalClient,
  dispatchCrashToLocalClient,
  dispatchResponseToLocalClient,
  expireLocalClientRequest,
  isOpenLocalClient,
  type LocalClient,
  releaseLocalClient,
  releaseLocalClientFromPreviousOwner,
} from "./crossTabLocalClient";
import {
  canUseCrossTabPrimitives,
  type LockManagerLike,
  lockManager,
} from "./crossTabLocks";
import { CrossTabOwner, type ModuleWorkerConstructor } from "./crossTabOwner";
import { isOwnerLockHeld, pollForOwner } from "./crossTabOwnership";
import {
  errorResponse,
  isCrossTabEnvelope,
  requestId,
} from "./crossTabProtocol";
import { DatabaseWorkerCrashError } from "./workerCrash";

const CROSS_TAB_CHANNEL_NAME = "tearleads-sqlite-worker";
const CROSS_TAB_OWNER_LOCK_NAME = "tearleads-sqlite-worker-owner";
const CROSS_TAB_REQUEST_TIMEOUT_MS = 10_000;

interface CrossTabDatabaseWorker extends WorkerLike {
  close(): void;
  /**
   * Abrupt teardown for a runtime that could not close gracefully — its worker
   * went silent, so the `close` round-trip never came back to stop the owner via
   * {@link CrossTabOwner.stop}. Unregisters this client and, when safe, force-stops
   * the owner so the next boot re-contends and builds a fresh owner instead of
   * routing into the dead one. See {@link CrossTabCoordinator.forceStopOwnerFor}.
   */
  forceStopOwner(): void;
}

class CrossTabCoordinator {
  private readonly channel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
  private hasCreatedClient = false;
  private readonly localClientsById = new Map<string, LocalClient>();
  private owner: CrossTabOwner | null = null;
  // Set if this tab won ownership but its owner worker failed to construct.
  // Cleared if a later bid succeeds in installing an owner.
  private ownerError: Error | null = null;
  // Resolves when ownership is settled for the current owner generation (this tab
  // won and installed/failed to construct an owner, or it observed another tab
  // already owns), so routing never posts remotely while no owner exists.
  private ownershipBidActive = false;
  private ownershipGeneration = 0;
  private ownershipSettled: Promise<void> = Promise.resolve();
  private retryOwnershipAfterBid = false;
  private settleOwnershipGate: () => void = () => {};

  constructor(
    private readonly workerUrl: string | URL,
    private readonly workerConstructor: ModuleWorkerConstructor,
  ) {
    this.resetOwnershipGate();
    this.channel.addEventListener("message", (event) => {
      this.handleChannelMessage(event);
    });
    // Start the first ownership bid; later clients can restart it after teardown.
    this.contendForOwnership();
  }

  createWorker(): CrossTabDatabaseWorker {
    const clientId = crypto.randomUUID();
    const events = new EventTarget();
    if (this.ownerError && this.hasCreatedClient) {
      this.ownerError = null;
      this.retryOwnershipAfterBid = this.ownershipBidActive;
      this.resetOwnershipGate();
    }
    this.localClientsById.set(clientId, createLocalClient(clientId, events));
    this.hasCreatedClient = true;
    this.contendForOwnership();

    return {
      postMessage: (message) => {
        this.route(clientId, message);
      },
      addEventListener(type, listener) {
        events.addEventListener(type, listener);
      },
      removeEventListener(type, listener) {
        events.removeEventListener(type, listener);
      },
      close: () => {
        this.unregisterLocalClient(clientId);
      },
      forceStopOwner: () => {
        this.forceStopOwnerFor(clientId);
      },
    };
  }

  /**
   * Tear down a possibly-wedged owner on abrupt runtime teardown when no other
   * local or remote client depends on it, so a later boot re-contends for a
   * fresh owner instead of routing into a hung worker.
   */
  private forceStopOwnerFor(clientId: string): void {
    // A lost client's database died with an earlier owner; the current owner
    // may never have served it, so its silence is no reason to stop it.
    const lost =
      this.localClientsById.get(clientId)?.connection.status === "lost";
    this.unregisterLocalClient(clientId);
    if (lost || this.hasOpenLocalClients()) {
      return;
    }

    const owner = this.owner;
    if (owner && !owner.hasActiveClientsExcept(clientId)) {
      owner.stop();
    }
  }

  private route(clientId: string, request: unknown): void {
    void this.routeAsync(clientId, request);
  }

  private async routeAsync(clientId: string, request: unknown): Promise<void> {
    const id = requestId(request);
    try {
      const localClient = this.localClientsById.get(clientId);
      if (localClient) {
        admitLocalClientRequest(localClient, request);
      }

      const hasClientLock = await this.waitForLocalClientLock(clientId);
      if (!this.localClientsById.has(clientId)) {
        return;
      }

      // Wait for ownership so this request is not posted into the void.
      if (!this.owner && !this.ownerError) {
        this.contendForOwnership();
      }
      await this.ownershipSettled;
      if (!this.localClientsById.has(clientId)) {
        return;
      }

      // A client can be lost while it waits, when this tab is promoted.
      if (localClient) {
        assertLocalClientConnected(localClient);
      }

      if (this.owner) {
        this.owner.route(clientId, request, { hasClientLock });
        return;
      }

      // This tab won ownership earlier but its owner worker failed to construct.
      // If another tab has since become a healthy owner, fall back to it; only
      // surface the construction error when no owner exists anywhere, so a single
      // tab whose worker cannot start fails fast instead of hanging on the timeout.
      if (this.ownerError && !(await this.anotherTabOwns())) {
        throw this.ownerError;
      }

      this.postRemoteRequest(clientId, request, hasClientLock);
    } catch (error: unknown) {
      if (id !== null) {
        this.dispatchLocalResponse(
          clientId,
          errorResponse(
            id,
            error instanceof Error
              ? error.message
              : "Failed to route database request.",
          ),
        );
      }
    }
  }

  private async waitForLocalClientLock(clientId: string): Promise<boolean> {
    const localClient = this.localClientsById.get(clientId);
    if (!localClient) {
      return false;
    }

    return localClient.liveness.ready;
  }

  private postRemoteRequest(
    clientId: string,
    request: unknown,
    hasClientLock: boolean,
  ): void {
    const id = requestId(request);
    const expiresAt = Date.now() + CROSS_TAB_REQUEST_TIMEOUT_MS;
    if (id !== null) {
      const localClient = this.localClientsById.get(clientId);
      localClient?.pendingRemoteRequestIds.add(id);
      const timeoutId = setTimeout(() => {
        this.channel.postMessage({ type: "disconnect", clientId });
        const currentClient = this.localClientsById.get(clientId);
        if (currentClient) {
          expireLocalClientRequest(
            currentClient,
            id,
            "Timed out waiting for the database owner tab.",
          );
          return;
        }
        this.dispatchLocalResponse(
          clientId,
          errorResponse(id, "Timed out waiting for the database owner tab."),
        );
      }, CROSS_TAB_REQUEST_TIMEOUT_MS);
      localClient?.timeoutsByRequestId.set(id, timeoutId);
    }

    this.channel.postMessage({
      type: "request",
      clientId,
      expiresAt,
      hasClientLock,
      request,
    });
  }

  private dispatchLocalResponse(clientId: string, response: unknown): void {
    const localClient = this.localClientsById.get(clientId);
    if (localClient) {
      dispatchResponseToLocalClient(localClient, response);
    }
  }

  private dispatchLocalError(
    clientId: string,
    error: DatabaseWorkerCrashError,
  ): void {
    const localClient = this.localClientsById.get(clientId);
    if (localClient) {
      dispatchCrashToLocalClient(localClient, error);
    }
  }

  // A crashed owner worker is the same failure class as one that never
  // constructed: record it so routing fails fast instead of rebuilding the
  // crashed worker on the next bid (`contendForOwnership` and the post-release
  // retry both stop on `ownerError`), and fail every local client — including
  // one whose first request has not been routed yet, which is exactly where a
  // script-load failure lands. The next `createWorker()` (a fresh runtime boot)
  // clears the error and re-contends.
  private handleOwnerCrash(error: DatabaseWorkerCrashError): void {
    this.ownerError = error;
    for (const localClient of this.localClientsById.values()) {
      dispatchCrashToLocalClient(localClient, error);
    }
  }

  private unregisterLocalClient(clientId: string): void {
    const localClient = this.localClientsById.get(clientId);
    if (localClient) {
      releaseLocalClient(localClient);
    }

    this.localClientsById.delete(clientId);
  }

  private handleChannelMessage(event: MessageEvent): void {
    const envelope = event.data;
    if (!isCrossTabEnvelope(envelope)) {
      return;
    }

    if (envelope.type === "request") {
      this.owner?.route(envelope.clientId, envelope.request, {
        ...(typeof envelope.expiresAt === "number"
          ? { expiresAt: envelope.expiresAt }
          : {}),
        hasClientLock: envelope.hasClientLock === true,
      });
      return;
    }

    if (envelope.type === "disconnect") {
      this.owner?.disconnectClient(envelope.clientId);
      return;
    }

    if (envelope.type === "error") {
      this.dispatchLocalError(
        envelope.clientId,
        new DatabaseWorkerCrashError(envelope.detail),
      );
      return;
    }

    this.dispatchLocalResponse(envelope.clientId, envelope.response);
  }

  /**
   * Hold one blocking owner-lock bid. The current holder owns until it releases;
   * queued bidders are promoted when the holder disappears.
   */
  private contendForOwnership(): void {
    if (this.owner || this.ownershipBidActive || this.ownerError) {
      return;
    }

    const locks = lockManager();
    if (!locks) {
      // No Web Locks: unblock routing and rely on the request timeout.
      this.settleOwnership();
      return;
    }

    this.ownershipBidActive = true;
    const generation = this.ownershipGeneration;
    // A non-owner tab's blocking bid stays queued (never enters its callback)
    // until the current owner dies, so it cannot settle the routing gate on its
    // own. Settle it from here as soon as ownership is known either way.
    this.observeExistingOwner(locks, generation);

    let releasedNormally = false;

    void locks
      .request(CROSS_TAB_OWNER_LOCK_NAME, null, async () => {
        let releaseOwner: (() => void) | null = null;
        const ownerReleased = new Promise<void>((resolve) => {
          releaseOwner = resolve;
        });
        try {
          const owner = new CrossTabOwner(
            this.workerUrl,
            this.workerConstructor,
            this.channel,
            (clientId, response) =>
              this.dispatchLocalResponse(clientId, response),
            (error) => this.handleOwnerCrash(error),
            () => {
              if (this.owner === owner) {
                this.owner = null;
                // After a crash the gate stays settled: routing fails fast on
                // the recorded error instead of waiting for a bid that must
                // not run until a fresh client asks for one.
                if (!this.ownerError) {
                  this.resetOwnershipGate();
                }
              }
              releaseOwner?.();
            },
          );
          this.owner = owner;
          this.ownerError = null;
          // The previous owner is gone, with every database it had open.
          this.releaseClientsFromPreviousOwner();
          this.settleOwnership(generation);
          await ownerReleased;
          releasedNormally = true;
        } catch (error) {
          // This tab won ownership but could not stand up the owner worker. Record
          // the failure so its own clients see the error instead of hanging, then
          // rethrow to release the lock so another tab can try to own.
          this.owner = null;
          this.ownerError =
            error instanceof Error ? error : new Error(String(error));
          this.releaseClientsFromPreviousOwner();
          this.settleOwnership(generation);
          throw error;
        }
      })
      .catch(() => {
        // The bid itself failed (e.g. the lock manager rejected). Unblock routing
        // so requests fall back to the remote path instead of hanging forever.
        this.settleOwnership(generation);
      })
      .finally(() => {
        this.ownershipBidActive = false;
        const shouldRetryOwnership =
          releasedNormally || this.retryOwnershipAfterBid;
        this.retryOwnershipAfterBid = false;
        if (!shouldRetryOwnership) {
          return;
        }

        queueMicrotask(() => {
          if (this.hasOpenLocalClients() && !this.owner && !this.ownerError) {
            this.contendForOwnership();
          }
        });
      });
  }

  private hasOpenLocalClients(): boolean {
    for (const localClient of this.localClientsById.values()) {
      if (isOpenLocalClient(localClient)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Settle the initial routing gate on a tab that did NOT win ownership. Runs
   * concurrently with the blocking bid above; whichever resolves first settles the
   * gate (the bid settles it on the tab that becomes owner, this settles it on
   * every other tab). See {@link pollForOwner} for why this polls.
   *
   * Falls back to settling immediately when the lock manager cannot be queried, so
   * routing is never blocked indefinitely.
   */
  private observeExistingOwner(
    locks: LockManagerLike,
    generation: number,
  ): void {
    if (!locks.query) {
      // No query support: cannot observe another tab's owner without contending
      // for the lock (which would steal it). Settle so routing proceeds remotely.
      this.settleOwnership(generation);
      return;
    }

    void pollForOwner({
      locks,
      lockName: CROSS_TAB_OWNER_LOCK_NAME,
      hasOwner: () => this.owner !== null,
      settle: () => this.settleOwnership(generation),
    });
  }

  private resetOwnershipGate(): void {
    this.ownershipGeneration += 1;
    this.ownershipSettled = new Promise((resolve) => {
      this.settleOwnershipGate = resolve;
    });
  }

  private settleOwnership(generation = this.ownershipGeneration): void {
    if (generation !== this.ownershipGeneration) {
      return;
    }

    this.settleOwnershipGate();
  }

  /**
   * Whether some other tab currently holds the owner lock. Used by routing to
   * decide, when this tab's own owner failed to construct, between surfacing that
   * error (no owner anywhere) and falling back to a healthy remote owner. Returns
   * false when the lock cannot be queried, so routing posts remotely and lets the
   * request/timeout path decide rather than throwing a possibly-stale error.
   */
  private async anotherTabOwns(): Promise<boolean> {
    if (this.owner) {
      return false;
    }

    const locks = lockManager();
    return locks ? isOwnerLockHeld(locks, CROSS_TAB_OWNER_LOCK_NAME) : false;
  }

  // Called when this tab takes the owner lock: the owner its clients had been
  // routing to is gone (see releaseLocalClientFromPreviousOwner).
  private releaseClientsFromPreviousOwner(): void {
    for (const localClient of this.localClientsById.values()) {
      releaseLocalClientFromPreviousOwner(localClient);
    }
  }
}

const coordinatorsByWorkerUrl = new Map<string, CrossTabCoordinator>();

export function createCrossTabDatabaseWorker(
  workerUrl: string | URL,
  workerConstructor: ModuleWorkerConstructor,
): CrossTabDatabaseWorker | null {
  if (!canUseCrossTabPrimitives()) {
    return null;
  }

  const key = String(workerUrl);
  let coordinator = coordinatorsByWorkerUrl.get(key);
  if (!coordinator) {
    coordinator = new CrossTabCoordinator(workerUrl, workerConstructor);
    coordinatorsByWorkerUrl.set(key, coordinator);
  }

  return coordinator.createWorker();
}
