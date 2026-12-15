import type { BlobStore } from "../../data/blobs/blobContracts";
import {
  type BlobThumbnailRenderer,
  type BlobThumbnailRuntime,
  type BlobThumbnailSize,
  reportedErrorName,
  type ThumbnailDraw,
} from "../../data/blobs/blobThumbnails";
import { createListenerSet } from "../../data/shared/listenerSet";
import { backfillAttachmentThumbnails } from "../../workflows/documents/attachments/attachmentThumbnailBackfill";
import {
  type AttachmentThumbnail,
  readAttachmentThumbnail,
} from "../../workflows/documents/attachments/attachmentThumbnails";
import {
  createThumbnailDrawRun,
  type ThumbnailDrawSink,
} from "../../workflows/documents/attachments/thumbnailDrawLog";
import type { WorkflowRuntimeGroups } from "../../workflows/shared/runtimeInput";
import {
  initialThumbnailBackfillState,
  type ThumbnailBackfillEffect,
  type ThumbnailBackfillEvent,
  type ThumbnailBackfillPhase,
  type ThumbnailBackfillState,
  transitionThumbnailBackfill,
} from "./thumbnailBackfillMachine";

/** What the facade reads from the workflow runtime, bound once it exists. */
export interface ThumbnailRuntimeAccess {
  readonly log: (message: string) => void;
  readonly logError: (message: string) => void;
  readonly workflowInput: () => Pick<WorkflowRuntimeGroups, "infra">;
}

/**
 * `tearleads.thumbnails`: the device setting that draws thumbnails as
 * attachments are written or downloaded, the backfill that catches up when
 * the setting is turned on, and reads for display. Turning the setting off
 * stops drawing; thumbnails already drawn are still read.
 */
export class Thumbnails {
  private setting: boolean;
  private state: ThumbnailBackfillState;
  private access: ThumbnailRuntimeAccess | null = null;
  // Aborted when the setting or the open database changes, or on dispose, so
  // draws queued before then stop.
  private scope = new AbortController();
  private readonly controllers = new Map<number, AbortController>();
  private readonly backfillListeners = createListenerSet();
  private readonly changeListeners = createListenerSet<[string | null]>();
  private readonly drawListeners = createListenerSet<[ThumbnailDraw]>();
  private readonly runtimes = new WeakMap<BlobStore, BlobThumbnailRuntime>();
  // Lines go to the host's log once the runtime is bound; none are drawn before.
  private readonly drawSink: ThumbnailDrawSink = {
    log: (message) => this.access?.log(message),
    logError: (message) => this.access?.logError(message),
    notify: (draw) => this.drawListeners.notify(draw),
  };

  constructor(
    private readonly renderer: BlobThumbnailRenderer | null,
    enabled = true,
  ) {
    this.setting = enabled;
    this.state = initialThumbnailBackfillState(this.drawing);
  }

  /** @internal The client's thumbnails, from its construction options. */
  static fromOptions(options: {
    readonly thumbnailRenderer?: BlobThumbnailRenderer | undefined;
    readonly thumbnailsEnabled?: boolean | undefined;
  }): Thumbnails {
    return new Thumbnails(
      options.thumbnailRenderer ?? null,
      options.thumbnailsEnabled ?? true,
    );
  }

  /** The device setting, whether or not this host can draw. */
  get enabled(): boolean {
    return this.setting;
  }

  /** The backfill's progress for the open database. */
  get backfill(): ThumbnailBackfillPhase {
    return this.state.phase;
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.setting) return;
    this.setting = enabled;
    this.resetScope();
    const phase = this.state.phase;
    this.send({ enabled: this.drawing, type: "settingChanged" });
    // The setting changed even when the backfill phase did not.
    if (this.state.phase === phase) this.backfillListeners.notify();
  }

  /**
   * Runs a backfill pass now, or one more after the pass under way. Does
   * nothing while the setting is off or no database is open.
   */
  requestBackfill(): void {
    this.send({ type: "requested" });
  }

  /** Subscribe to backfill progress; returns the unsubscribe handle. */
  subscribe = (listener: () => void): (() => void) =>
    this.backfillListeners.subscribe(listener);

  /**
   * Subscribe to a source's thumbnails being written or removed. The listener
   * gets null when every source's may have changed: another database opened,
   * or none is open, so a read made before then is out of date.
   */
  subscribeChanges = (
    listener: (storageKey: string | null) => void,
  ): (() => void) => this.changeListeners.subscribe(listener);

  /**
   * Subscribe to every draw this device attempts: its trigger, the source's
   * type and size, its timings, and whether it was drawn, refused (with the
   * reason), or failed (with the stage and what was thrown). Draws that were
   * cancelled are not announced. The SDK already logs them; hosts forward
   * them to their own diagnostics. A failure's `error` is the raw thrown
   * value, whose text can name a storage key: reduce it before it leaves the
   * device.
   */
  subscribeDraws = (listener: (draw: ThumbnailDraw) => void): (() => void) =>
    this.drawListeners.subscribe(listener);

  /** A source attachment's thumbnail at one size, or null when it has none. */
  async read(
    storageKey: string,
    size: BlobThumbnailSize,
  ): Promise<AttachmentThumbnail | null> {
    const infra = this.access?.workflowInput().infra;
    if (infra?.dbStatus !== "ready") return null;
    return readAttachmentThumbnail({
      execSql: infra.execSql,
      size,
      storageKey,
      thumbnails: infra.thumbnails,
    });
  }

  /** @internal The workflow runtime's view of one bound thumbnail store. */
  runtimeFor(store: BlobStore): BlobThumbnailRuntime {
    let runtime = this.runtimes.get(store);
    if (!runtime) {
      runtime = {
        isEnabled: () => this.drawing,
        notifyChanged: (storageKey) => this.changeListeners.notify(storageKey),
        renderer: this.renderer,
        scopeSignal: () => this.scope.signal,
        startDraws: (trigger) => createThumbnailDrawRun(trigger, this.drawSink),
        store,
      };
      this.runtimes.set(store, runtime);
    }
    return runtime;
  }

  /** @internal Bound by the composition root once the runtime exists. */
  bindRuntime(access: ThumbnailRuntimeAccess): void {
    this.access = access;
  }

  /** @internal The open database and identity, or null while none is ready. */
  databaseChanged(databaseKey: string | null): void {
    const changed = databaseKey !== this.state.databaseKey;
    if (changed) this.resetScope();
    this.send({ databaseKey, type: "databaseChanged" });
    if (changed) this.changeListeners.notify(null);
  }

  /**
   * @internal Ends the current scope's drawing: queued draws and any pass
   * stop. Like `Tearleads.dispose()`, which the app calls at every identity
   * change, it leaves the facade usable: the next identity's database starts
   * a pass, and should the change fail, a request still runs one here.
   */
  dispose(): void {
    this.resetScope();
    this.send({ type: "stopped" });
  }

  private resetScope(): void {
    this.scope.abort();
    this.scope = new AbortController();
  }

  private get drawing(): boolean {
    return this.setting && this.renderer !== null;
  }

  private send(event: ThumbnailBackfillEvent): void {
    const previous = this.state;
    const transition = transitionThumbnailBackfill(previous, event);
    this.state = transition.state;
    for (const effect of transition.effects) this.run(effect);
    if (transition.state.phase !== previous.phase)
      this.backfillListeners.notify();
  }

  private run(effect: ThumbnailBackfillEffect): void {
    if (effect.type === "abort") {
      this.controllers.get(effect.run)?.abort();
      this.controllers.delete(effect.run);
      return;
    }
    const controller = new AbortController();
    this.controllers.set(effect.run, controller);
    void this.backfillPass(effect.run, controller.signal).finally(() => {
      this.controllers.delete(effect.run);
      this.send({ run: effect.run, type: "finished" });
    });
  }

  private async backfillPass(run: number, signal: AbortSignal): Promise<void> {
    const access = this.access;
    const infra = access?.workflowInput().infra;
    const thumbnails = infra?.thumbnails;
    if (!access || !infra || infra.dbStatus !== "ready" || !thumbnails) return;
    try {
      await backfillAttachmentThumbnails({
        blobStore: infra.blobStore,
        execSql: infra.execSql,
        onProgress: ({ done, total }) =>
          this.send({ done, run, total, type: "progressed" }),
        signal,
        thumbnails,
      });
    } catch (error) {
      // A database that closed mid-pass ends it; the next one starts afresh.
      if (!signal.aborted)
        access.logError(
          `Thumbnails: backfill stopped: ${reportedErrorName(error)}`,
        );
    }
  }
}
