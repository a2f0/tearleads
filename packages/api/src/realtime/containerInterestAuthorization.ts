import {
  MAX_WS_INTEREST_CONTAINER_IDS,
  serializeWsServerMessage,
} from "@tearleads/validators/realtime";
import { reportBackgroundFailure } from "../diagnostics/reportBackgroundFailure";
import { ContainerInterestQueries } from "./containerInterestQueries";
import type { ProofAgePolicy } from "./containerInterestRevalidation";
import {
  type AuthorizeContainerAccess,
  MAX_PATH_CONTAINERS_PER_AUTHORIZATION,
  type VerifiedContainerInterest,
} from "./containerInterestTypes";
import { closeSafely, sendSafely, type WsConnection } from "./wsConnection";
import type { AppliedInterest, WsEventRouter } from "./wsRouting";

type Interest = Exclude<AppliedInterest, null>;
const MAX_PENDING_DECLARATIONS = 32;
const MAX_PENDING_CONTAINER_IDS = 512;
const MAX_INSTALLED_CONTAINER_IDS = MAX_WS_INTEREST_CONTAINER_IDS;

/**
 * Admit declared subtree roots in order up to the per-socket installed cap
 * (`MAX_INSTALLED_CONTAINER_IDS`) and cumulative ancestor-path budget
 * (`MAX_PATH_CONTAINERS_PER_AUTHORIZATION`). Existing holds keep their slots
 * when re-added so refreshes succeed while excess new roots are refused
 * (omitted from authorization and ack).
 */
function admitDeclarationIds(
  kind: Interest["kind"],
  ids: readonly string[],
  heldProofs: readonly VerifiedContainerInterest[],
): string[] {
  if (kind === "remove") return [...ids];
  if (kind === "replace") return ids.slice(0, MAX_INSTALLED_CONTAINER_IDS);
  const held = new Set(heldProofs.map((proof) => proof.containerId));
  let usedByAllHeldPaths = 0;
  for (const proof of heldProofs) {
    usedByAllHeldPaths += proof.pathContainerIds.length;
  }
  const remainingPathSlots = Math.max(
    0,
    MAX_PATH_CONTAINERS_PER_AUTHORIZATION - usedByAllHeldPaths,
  );
  let remainingNewSlots = Math.min(
    Math.max(0, MAX_INSTALLED_CONTAINER_IDS - held.size),
    remainingPathSlots,
  );
  const admitted: string[] = [];
  for (const id of ids) {
    if (held.has(id)) {
      admitted.push(id);
      continue;
    }
    if (remainingNewSlots <= 0) continue;
    remainingNewSlots--;
    admitted.push(id);
  }
  return admitted;
}

/**
 * Bound cumulative installed ancestor-path slots per socket to
 * `MAX_PATH_CONTAINERS_PER_AUTHORIZATION` so incremental `add` frames cannot
 * accumulate more path containers than a single `revalidate()` pass can verify.
 * On `add`, refreshed proofs for already-held roots are admitted before new
 * roots so a new root cannot displace an existing subscription. If a held
 * root's own refreshed path grew past the budget and had to be dropped, the
 * caller sends `resync_required` for it.
 */
function admitProofsWithinPathBudget(
  kind: Interest["kind"],
  appliedIds: readonly string[],
  proofs: readonly VerifiedContainerInterest[],
  heldProofs: readonly VerifiedContainerInterest[],
): VerifiedContainerInterest[] {
  if (kind === "remove") return [];
  let usedPathContainers = 0;
  const previouslyHeldIds = new Set(
    heldProofs.map((proof) => proof.containerId),
  );
  if (kind === "add") {
    const replaced = new Set(appliedIds);
    for (const proof of heldProofs) {
      if (!replaced.has(proof.containerId)) {
        usedPathContainers += proof.pathContainerIds.length;
      }
    }
  }
  const ordered =
    kind === "add"
      ? [
          ...proofs.filter((proof) => previouslyHeldIds.has(proof.containerId)),
          ...proofs.filter(
            (proof) => !previouslyHeldIds.has(proof.containerId),
          ),
        ]
      : proofs;
  const admitted: VerifiedContainerInterest[] = [];
  for (const proof of ordered) {
    const cost = proof.pathContainerIds.length;
    if (usedPathContainers + cost > MAX_PATH_CONTAINERS_PER_AUTHORIZATION) {
      continue;
    }
    usedPathContainers += cost;
    admitted.push(proof);
  }
  return admitted;
}

function droppedHeldIdsOnAdd(
  previousHeld: readonly VerifiedContainerInterest[],
  proofs: readonly VerifiedContainerInterest[],
  acceptedProofs: readonly VerifiedContainerInterest[],
): string[] {
  const previouslyHeldIds = new Set(previousHeld.map((p) => p.containerId));
  const acceptedIds = new Set(acceptedProofs.map((p) => p.containerId));
  return proofs
    .map((p) => p.containerId)
    .filter((id) => previouslyHeldIds.has(id) && !acceptedIds.has(id));
}

function sendResyncRequired(ws: WsConnection, containerIds: string[]): void {
  if (containerIds.length === 0) return;
  sendSafely(
    ws,
    serializeWsServerMessage({ type: "resync_required", containerIds }),
  );
}

interface SocketState {
  pending: Promise<void>;
  declarations: number;
  containerIds: number;
  /** A reconnect asked for a full resync; held until a verification lands. */
  resyncAll: boolean;
  /** When every installed proof was last confirmed by a full verification. */
  verifiedAt: number;
  /** Bumped by an eviction so a pass that started earlier discards its result. */
  epoch: number;
  /** The revalidation pass queued or in flight, if any; passes never stack. */
  revalidation: Promise<void> | null;
  /** Cancels the timer that evicts at `verifiedAt + maxProofAgeMs`. */
  deadline: (() => void) | null;
}

export class ContainerInterestAuthorizer {
  private readonly states = new WeakMap<WsConnection, SocketState>();
  private stopped = false;
  private readonly queries: ContainerInterestQueries;

  constructor(
    authorize: AuthorizeContainerAccess,
    authorizationTimeoutMs: number,
    private readonly router: WsEventRouter,
    private readonly proofAge: ProofAgePolicy,
  ) {
    this.queries = new ContainerInterestQueries(
      authorize,
      authorizationTimeoutMs,
    );
  }

  snapshotVerifiedAt(ws: WsConnection): number {
    return this.states.get(ws)?.verifiedAt ?? 0;
  }

  /**
   * A new socket starts with no container interest, so it receives no
   * container hint until its own declaration is authorized. A hibernation
   * restore keeps the saved proof age instead of re-dating its proofs.
   */
  open(ws: WsConnection, restored?: { readonly verifiedAt: number }): void {
    const state: SocketState = {
      pending: Promise.resolve(),
      declarations: 0,
      containerIds: 0,
      resyncAll: false,
      verifiedAt: restored?.verifiedAt ?? this.proofAge.now(),
      epoch: 0,
      revalidation: null,
      deadline: null,
    };
    this.states.set(ws, state);
    this.armDeadline(ws, state);
  }

  close(ws: WsConnection): void {
    this.states.get(ws)?.deadline?.();
    this.states.delete(ws);
  }

  /** Gateway shutdown: disarm every proof deadline and arm none afterwards. */
  stop(): void {
    this.stopped = true;
    for (const ws of this.router.openSockets()) {
      const state = this.states.get(ws);
      if (!state) continue;
      state.deadline?.();
      state.deadline = null;
    }
  }

  /** A completed verification re-dates the proofs and re-arms their deadline. */
  private confirm(ws: WsConnection, state: SocketState): void {
    state.verifiedAt = this.proofAge.now();
    ws.stateChanged?.();
    this.armDeadline(ws, state);
  }

  /**
   * The proof-age bound is a wall-clock deadline, not a tick: the timer fires
   * at exactly `verifiedAt + maxProofAgeMs` and evicts whatever no completed
   * verification has re-dated by then, independent of the jittered
   * revalidation ticks and of the declaration queue.
   */
  private armDeadline(ws: WsConnection, state: SocketState | undefined): void {
    if (!state || !this.isOpen(ws)) return;
    state.deadline?.();
    state.deadline = null;
    const { maxProofAgeMs, now, schedule } = this.proofAge;
    if (maxProofAgeMs <= 0 || this.stopped) return;
    state.deadline = schedule(
      () => {
        state.deadline = null;
        if (this.states.get(ws) !== state) return;
        this.evictUnconfirmed(ws, state, this.router.interestOf(ws));
        // Fired ahead of the clock or found nothing due: stay armed.
        if (!state.deadline) this.armDeadline(ws, state);
      },
      Math.max(0, state.verifiedAt + maxProofAgeMs - now()),
    );
  }

  invalidateAccess(containerId: string): void {
    this.queries.invalidate(containerId);
  }

  /**
   * Re-verify every subscription this socket currently holds against the
   * signed access workflow, evicting (with `resync_required`) any the workflow
   * no longer grants. Bounds the window a lost `access_changed` leaves a revoked
   * subscription live. `resyncAll` additionally tells the client to resync every
   * held container — used when this process may have missed hints wholesale
   * (a pub/sub reconnect), not only access changes. Runs on the socket's own
   * queue so it never interleaves with a declaration; a verification failure
   * keeps the socket (the next pass retries) instead of closing it, and a
   * pending `resyncAll` survives the failure until a later pass succeeds.
   * Proof age is enforced by wall clock on every call, before anything is
   * queued: proofs no completed verification has confirmed within
   * `maxProofAgeMs` are evicted wholesale (`evictUnconfirmed`) whether the
   * pass that would confirm them is queued behind slow declarations, in
   * flight, or cannot be enqueued at all. Only a completed verification
   * re-dates the proofs, so a client cannot shelter a revoked subscription
   * behind a busy queue. Passes never stack: a tick that finds one queued or
   * in flight joins it — except a reconnect, whose in-flight pass may carry
   * proofs authorized before the outage; that pass is discarded (its epoch
   * is left behind) and a fresh verification carries the resync request.
   */
  revalidate(
    ws: WsConnection,
    options: { readonly resyncAll?: boolean } = {},
  ): Promise<void> {
    const state = this.states.get(ws);
    if (!state) return Promise.resolve();
    if (options.resyncAll) {
      state.resyncAll = true;
      if (state.revalidation) {
        state.epoch++;
        state.revalidation = null;
      }
    }
    this.evictUnconfirmed(ws, state, this.router.interestOf(ws));
    if (state.revalidation) return state.revalidation;
    if (state.declarations >= MAX_PENDING_DECLARATIONS)
      return Promise.resolve();
    const pass: Promise<void> = this.enqueue(ws, () =>
      this.runRevalidation(ws, state),
    ).finally(() => {
      if (state.revalidation === pass) state.revalidation = null;
    });
    state.revalidation = pass;
    return pass;
  }

  private async runRevalidation(
    ws: WsConnection,
    state: SocketState,
  ): Promise<void> {
    const ids = this.router.interestOf(ws);
    if (ids.length === 0) {
      // Nothing held means no container hint could have been missed, but a
      // share granted during the outage reached no socket either; this is the
      // frame on which the client re-lists its roots.
      if (state.resyncAll)
        sendSafely(
          ws,
          serializeWsServerMessage({
            type: "shared_with_you",
            userId: ws.data.userId,
          }),
        );
      state.resyncAll = false;
      this.confirm(ws, state);
      return;
    }
    // An eviction or reconnect while this pass runs supersedes it: it must
    // neither install (resurrecting dropped ids) nor re-query on its own.
    const epoch = state.epoch;
    try {
      await this.queries.run(
        ws,
        ids,
        () => this.isOpen(ws) && state.epoch === epoch,
        (proofs) => this.installRevalidated(ws, ids, proofs),
      );
    } catch (error) {
      console.error("Failed to revalidate websocket interest:", error);
      reportBackgroundFailure(error, "websocket.revalidate");
      this.evictUnconfirmed(ws, state, ids);
    }
  }

  /**
   * Fail closed. Proofs no verification has confirmed within the max age may
   * hide a lost revocation, so drop them all with one `resync_required`; the
   * client redeclares through fresh authorization.
   */
  private evictUnconfirmed(
    ws: WsConnection,
    state: SocketState,
    ids: string[],
  ): void {
    const { maxProofAgeMs, now } = this.proofAge;
    if (maxProofAgeMs <= 0 || now() - state.verifiedAt < maxProofAgeMs) return;
    if (!this.isOpen(ws)) return;
    // Whatever query this session has in flight predates the bound too; a
    // declaration waiting on it re-authorizes rather than installing it.
    this.queries.markStale(ws);
    if (ids.length === 0) {
      this.confirm(ws, state);
      return;
    }
    state.epoch++;
    this.router.applyAuthorizedContainerInterest(
      ws,
      { kind: "replace", containerIds: [] },
      [],
    );
    sendResyncRequired(ws, ids);
    state.resyncAll = false;
    this.confirm(ws, state);
  }

  revalidateAll(options: { readonly resyncAll?: boolean } = {}): Promise<void> {
    // Queries already running answer from access read before the outage; the
    // fresh passes below must await them but never accept their results.
    if (options.resyncAll) this.queries.markAllStale();
    return Promise.all(
      this.router.openSockets().map((ws) => this.revalidate(ws, options)),
    ).then(() => undefined);
  }

  private installRevalidated(
    ws: WsConnection,
    ids: string[],
    proofs: VerifiedContainerInterest[],
  ): void {
    const state = this.states.get(ws);
    if (!state) return;
    this.confirm(ws, state);
    const accepted = new Set(proofs.map((proof) => proof.containerId));
    const refused = ids.filter((id) => !accepted.has(id));
    // Re-adding the held set refreshes each surviving proof's dependency path
    // (a move re-parents it) and drops the refused ids in one step.
    this.router.applyAuthorizedContainerInterest(
      ws,
      { kind: "add", containerIds: ids },
      proofs,
    );
    const resync = state.resyncAll ? ids : refused;
    state.resyncAll = false;
    sendResyncRequired(ws, resync);
  }

  private installDeclaration(
    ws: WsConnection,
    declaration: Interest,
    ids: string[],
    admittedIds: string[],
    proofs: VerifiedContainerInterest[],
  ): void {
    const previousHeld = this.router.snapshotProofs(ws);
    const acceptedProofs = admitProofsWithinPathBudget(
      declaration.kind,
      admittedIds,
      proofs,
      previousHeld,
    );
    const appliedDeclaration: Interest =
      admittedIds.length === declaration.containerIds.length
        ? declaration
        : { ...declaration, containerIds: admittedIds };
    this.router.applyAuthorizedContainerInterest(
      ws,
      appliedDeclaration,
      acceptedProofs,
    );
    if (declaration.kind === "add") {
      sendResyncRequired(
        ws,
        droppedHeldIdsOnAdd(previousHeld, proofs, acceptedProofs),
      );
    }
    // A replace leaves only proofs verified just now installed.
    const state = this.states.get(ws);
    if (state && declaration.kind === "replace") this.confirm(ws, state);
    // An acknowledgement means processing is complete, including denials.
    // It lets reconnect reconciliation remove stale local IDs over HTTP.
    if (declaration.declarationId)
      sendSafely(
        ws,
        serializeWsServerMessage({
          type: "known_containers_ack",
          containerIds:
            declaration.kind === "remove"
              ? ids
              : acceptedProofs.map((proof) => proof.containerId),
          declarationId: declaration.declarationId,
        }),
      );
  }

  apply(ws: WsConnection, declaration: Interest): Promise<void> {
    return this.enqueue(
      ws,
      async () => {
        const ids = [...new Set(declaration.containerIds)];
        const admittedIds = admitDeclarationIds(
          declaration.kind,
          ids,
          this.router.snapshotProofs(ws),
        );
        const install = (proofs: VerifiedContainerInterest[]): void =>
          this.installDeclaration(ws, declaration, ids, admittedIds, proofs);
        if (declaration.kind === "remove") install([]);
        else
          await this.queries.run(
            ws,
            admittedIds,
            () => this.isOpen(ws),
            install,
          );
      },
      declaration.containerIds.length,
    );
  }

  private isOpen(ws: WsConnection): boolean {
    return this.states.has(ws) && this.router.isOpen(ws);
  }

  private enqueue(
    ws: WsConnection,
    operation: () => Promise<void>,
    containerIds = 0,
  ): Promise<void> {
    const state = this.states.get(ws);
    if (!state) return Promise.resolve();
    if (
      state.declarations >= MAX_PENDING_DECLARATIONS ||
      state.containerIds + containerIds > MAX_PENDING_CONTAINER_IDS
    ) {
      this.close(ws);
      this.router.close(ws);
      closeSafely(ws, 1013, "Too many pending container declarations");
      return Promise.resolve();
    }
    state.declarations++;
    state.containerIds += containerIds;
    state.pending = state.pending
      .then(async () => {
        if (this.states.get(ws) !== state || !this.router.isOpen(ws)) return;
        await operation();
      })
      .catch((error: unknown) => {
        reportBackgroundFailure(error, "websocket.operation");
        if (this.states.get(ws) !== state) return;
        this.close(ws);
        this.router.close(ws);
        closeSafely(ws, 1011, "Container authorization unavailable");
      })
      .finally(() => {
        state.declarations--;
        state.containerIds -= containerIds;
      });
    return state.pending;
  }
}
