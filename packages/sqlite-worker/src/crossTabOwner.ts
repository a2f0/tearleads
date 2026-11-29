import type { WorkerLike } from "./client";
import { queryLiveClientIds } from "./crossTabLocks";
import { requestId, requestMethod, responseId } from "./crossTabProtocol";
import { disconnectMessagePort } from "./renewedClientTransport";
import { WORKER_CONNECT_PORT_MESSAGE_TYPE } from "./types";
import {
  DatabaseWorkerCrashError,
  describeWorkerErrorEvent,
} from "./workerCrash";

const CROSS_TAB_CLIENT_SWEEP_INTERVAL_MS = 1_000;
const MAX_RETIRED_CLIENT_IDS = 256;

export interface ModuleWorkerLike extends WorkerLike {
  terminate(): void;
}

export interface ModuleWorkerConstructor {
  new (scriptURL: string | URL, options?: WorkerOptions): ModuleWorkerLike;
}

interface CrossTabRouteOptions {
  readonly expiresAt?: number | undefined;
  readonly hasClientLock: boolean;
}

/**
 * The single per-origin owner: it constructs the dedicated SQLite worker, opens a
 * `MessagePort` per logical client (local or remote), forwards each client's
 * requests to the worker, and fans the worker's responses back to the originating
 * client (locally via {@link dispatchLocalResponse}, and over the broadcast
 * channel for remote tabs).
 *
 * Exactly one owner exists at a time; {@link CrossTabCoordinator} installs it
 * while it holds the owner lock and tears it down via {@link release} when the
 * lock is released. Clients whose Web Lock liveness disappears (their tab is gone)
 * are reaped by the periodic sweep so a crashed tab cannot pin the owner open.
 */
export class CrossTabOwner {
  private readonly activeClientIds = new Set<string>();
  private readonly methodsByClientRequestId = new Map<
    string,
    Map<number, string>
  >();
  private readonly portsByClientId = new Map<string, MessagePort>();
  private readonly retiredClientIds = new Set<string>();
  private readonly sweepIntervalId: ReturnType<typeof setInterval>;
  private readonly trackableClientIds = new Set<string>();
  private readonly worker: ModuleWorkerLike;
  private stopped = false;
  private sweepInFlight = false;

  constructor(
    workerUrl: string | URL,
    workerConstructor: ModuleWorkerConstructor,
    private readonly channel: BroadcastChannel,
    private readonly dispatchLocalResponse: (
      clientId: string,
      response: unknown,
    ) => void,
    private readonly onWorkerCrash: (error: DatabaseWorkerCrashError) => void,
    private readonly release: () => void,
  ) {
    this.worker = new workerConstructor(workerUrl, { type: "module" });
    this.worker.addEventListener("error", (event) => {
      this.handleWorkerError(event);
    });
    this.sweepIntervalId = setInterval(() => {
      void this.sweepInactiveClients();
    }, CROSS_TAB_CLIENT_SWEEP_INTERVAL_MS);
  }

  /**
   * Whether this owner is currently serving any client other than `clientId` —
   * e.g. a remote client routed from another tab. Used to gate a force-stop so
   * tearing down one wedged local runtime cannot terminate the owner out from
   * under a sibling tab that is still routing requests here.
   */
  hasActiveClientsExcept(clientId: string): boolean {
    for (const id of this.activeClientIds) {
      if (id !== clientId) {
        return true;
      }
    }

    return false;
  }

  route(
    clientId: string,
    request: unknown,
    options: CrossTabRouteOptions,
  ): void {
    if (this.stopped) {
      return;
    }
    if (this.retiredClientIds.has(clientId)) {
      // This client's port was already retired after a timeout/disconnect; do
      // not open a fresh uninitialized port behind a throttled sender tab.
      this.channel.postMessage({ type: "disconnected", clientId });
      return;
    }
    if (
      typeof options.expiresAt === "number" &&
      Date.now() >= options.expiresAt
    ) {
      // Request already timed out on the sender tab; if this client had an open
      // port, retire it (rolling back any open transaction, and stopping the
      // owner if an expired close/delete left it idle) and notify the sender so
      // it transitions to lost immediately from any open/closing state.
      if (this.portsByClientId.has(clientId)) {
        const method = requestMethod(request);
        this.retireClient(clientId, {
          stopWhenIdle: method === "close" || method === "delete",
        });
      }
      return;
    }

    const port = this.ensurePort(clientId);
    this.rememberMethod(clientId, request);
    this.activeClientIds.add(clientId);
    if (options.hasClientLock) {
      this.trackableClientIds.add(clientId);
    }

    port.postMessage(request);
    // No per-request sweep: each one runs an async lock-manager query on the hot
    // path, and the periodic interval sweep already reaps crashed clients within a
    // second — fast enough, since a dropped client only needs cleanup, not an
    // instant response.
  }

  disconnectClient(clientId: string): void {
    if (this.stopped) {
      return;
    }
    this.rememberRetiredClient(clientId);
    this.closeClient(clientId);
  }

  stop(): void {
    if (this.stopped) {
      return;
    }

    this.stopped = true;
    clearInterval(this.sweepIntervalId);
    for (const port of this.portsByClientId.values()) {
      port.close();
    }
    this.portsByClientId.clear();
    this.retiredClientIds.clear();
    this.activeClientIds.clear();
    this.trackableClientIds.clear();
    this.methodsByClientRequestId.clear();
    this.worker.terminate();
    this.release();
  }

  private rememberRetiredClient(clientId: string): void {
    this.retiredClientIds.delete(clientId);
    this.retiredClientIds.add(clientId);
    if (this.retiredClientIds.size > MAX_RETIRED_CLIENT_IDS) {
      const [oldest] = this.retiredClientIds;
      if (oldest !== undefined) {
        this.retiredClientIds.delete(oldest);
      }
    }
  }

  private retireClient(
    clientId: string,
    options: { stopWhenIdle: boolean } = { stopWhenIdle: false },
  ): void {
    this.rememberRetiredClient(clientId);
    this.closeClient(clientId, options);
    this.channel.postMessage({ type: "disconnected", clientId });
  }

  private ensurePort(clientId: string): MessagePort {
    const existing = this.portsByClientId.get(clientId);
    if (existing) {
      return existing;
    }

    const channel = new MessageChannel();
    channel.port1.start();
    channel.port1.addEventListener("message", (event) => {
      // A port `closeClient` retired stays open until the worker acknowledges
      // the disconnect; what it still carries belongs to no current request.
      if (this.portsByClientId.get(clientId) === channel.port1) {
        this.handleWorkerResponse(clientId, event);
      }
    });
    this.worker.postMessage({ type: WORKER_CONNECT_PORT_MESSAGE_TYPE }, [
      channel.port2,
    ]);
    this.portsByClientId.set(clientId, channel.port1);
    return channel.port1;
  }

  private handleWorkerResponse(clientId: string, event: MessageEvent): void {
    const response = event.data;
    const method = this.takeMethod(clientId, response);
    this.dispatchLocalResponse(clientId, response);
    this.channel.postMessage({
      type: "response",
      clientId,
      response,
    });

    // A `close`/`delete` is explicit teardown (logout / forget-local-data) for one
    // client. Drop it, and once no clients remain, tear the whole owner down —
    // terminate the worker and release the owner lock so the freed OPFS handles are
    // available to the next boot. While other tabs' clients are still attached the
    // owner keeps running for them.
    if (method === "close" || method === "delete") {
      this.closeClient(clientId, { stopWhenIdle: true });
    }
  }

  // The worker threw outside any request (a failed script load, an uncaught
  // exception in its message handling), so nothing it was asked will be answered
  // and nothing it is asked next can be trusted. Tell the remote tabs it was
  // serving over the channel, hand the crash to the coordinator — which fails
  // every local client, routed or not, since a script-load failure lands before
  // the first request — then tear the owner down. Errors thrown inside a Worker
  // never reach the page's own handlers, so this listener is the only signal a
  // crash produces.
  private handleWorkerError(event: Event): void {
    if (this.stopped) {
      return;
    }

    const detail = describeWorkerErrorEvent(event);
    for (const clientId of this.activeClientIds) {
      this.channel.postMessage({ type: "error", clientId, detail });
    }
    this.onWorkerCrash(new DatabaseWorkerCrashError(detail));
    this.stop();
  }

  private rememberMethod(clientId: string, request: unknown): void {
    const id = requestId(request);
    const method = requestMethod(request);
    if (id === null || method === null) {
      return;
    }

    const methods =
      this.methodsByClientRequestId.get(clientId) ?? new Map<number, string>();
    methods.set(id, method);
    this.methodsByClientRequestId.set(clientId, methods);
  }

  private takeMethod(clientId: string, response: unknown): string | null {
    const id = responseId(response);
    if (id === null) {
      return null;
    }

    const methods = this.methodsByClientRequestId.get(clientId);
    const method = methods?.get(id) ?? null;
    methods?.delete(id);
    if (methods?.size === 0) {
      this.methodsByClientRequestId.delete(clientId);
    }

    return method;
  }

  private closeClient(
    clientId: string,
    options: { stopWhenIdle: boolean } = { stopWhenIdle: false },
  ): void {
    this.activeClientIds.delete(clientId);
    this.trackableClientIds.delete(clientId);
    // Tell the worker the client is gone, so it closes the client's
    // connection: a transaction a vanished tab left open is rolled back and
    // its transaction lease freed, instead of blocking every other tab. The
    // port closes once the worker acknowledges, or after a short bound.
    const port = this.portsByClientId.get(clientId) ?? null;
    this.portsByClientId.delete(clientId);
    disconnectMessagePort(port);
    this.methodsByClientRequestId.delete(clientId);

    // Only an explicit close/delete tears the owner down when the last client
    // leaves. A client that merely vanishes (the sweep below, or a crashed tab)
    // must NOT stop the owner: the coordinator holds the owner lock with a single
    // lifelong bid and never re-contends, so releasing here would strand this tab
    // — and any tab queued behind its lock — ownerless, timing out every later
    // request. A reopened client simply reuses the still-live worker.
    if (options.stopWhenIdle && this.activeClientIds.size === 0) {
      this.stop();
    }
  }

  private async sweepInactiveClients(): Promise<void> {
    if (
      this.stopped ||
      this.sweepInFlight ||
      this.trackableClientIds.size === 0
    ) {
      return;
    }

    this.sweepInFlight = true;
    try {
      const liveClientIds = await queryLiveClientIds();
      if (!liveClientIds || this.stopped) {
        return;
      }

      for (const clientId of [...this.trackableClientIds]) {
        if (liveClientIds.has(clientId)) {
          continue;
        }

        this.closeClient(clientId);
        if (this.stopped) {
          return;
        }
      }
    } finally {
      this.sweepInFlight = false;
    }
  }
}
