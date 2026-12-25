import type { BlobBytes } from "../../data/blobs/blobContracts";
import type {
  BlobThumbnailRenderer,
  BlobThumbnailSize,
  ThumbnailDraw,
  ThumbnailDrawRun,
  ThumbnailDrawTrigger,
} from "../../data/blobs/blobThumbnails";
import { createListenerSet } from "../../data/shared/listenerSet";
import {
  createThumbnailDrawRun,
  type ThumbnailDrawSink,
} from "../../workflows/documents/attachments/thumbnailDrawLog";
import {
  initialThumbnailBackfillState,
  publicThumbnailBackfillPhase,
  type ThumbnailBackfillEffect,
  type ThumbnailBackfillEvent,
  type ThumbnailBackfillPhase,
  type ThumbnailBackfillState,
  transitionThumbnailBackfill,
} from "./thumbnailBackfillMachine";

export interface AttachmentThumbnail {
  readonly bytes: BlobBytes;
  readonly mimeType: string;
}

export interface ThumbnailBackfillRunContext {
  readonly onProgress: (done: number, total: number) => void;
  readonly renderer: BlobThumbnailRenderer;
  readonly signal: AbortSignal;
  readonly startDraws: (trigger: ThumbnailDrawTrigger) => ThumbnailDrawRun;
}

/** Active engine-backed storage and backfill runner bound to `Thumbnails`. */
export interface ThumbnailBackend {
  readonly clear: () => Promise<number>;
  readonly read: (
    storageKey: string,
    size: BlobThumbnailSize,
  ) => Promise<AttachmentThumbnail | null>;
  readonly runBackfillPass: (
    context: ThumbnailBackfillRunContext,
  ) => Promise<void>;
  readonly subscribeChanges: (
    listener: (storageKey: string | null) => void,
  ) => () => void;
}

interface ThumbnailLogger {
  readonly log: (message: string) => void;
  readonly logError: (message: string) => void;
}

/**
 * `tearleads.thumbnails`: the device setting that draws thumbnails as
 * attachments are written or downloaded, the backfill that catches up when
 * the setting is turned on, cache clearing, and reads for display. Turning the
 * setting off stops drawing; thumbnails already drawn are still read.
 */
export class Thumbnails {
  private setting: boolean;
  private state: ThumbnailBackfillState;
  private publicPhase: ThumbnailBackfillPhase;
  private backend: ThumbnailBackend | null = null;
  private unsubscribeBackendChanges: (() => void) | null = null;
  private nextBackendToken = 1;
  private readonly controllers = new Map<number, AbortController>();
  private readonly backfillListeners = createListenerSet();
  private readonly changeListeners = createListenerSet<[string | null]>();
  private readonly drawListeners = createListenerSet<[ThumbnailDraw]>();
  private readonly drawSink: ThumbnailDrawSink;

  constructor(
    private readonly renderer: BlobThumbnailRenderer | null,
    enabled = true,
    logger?: ThumbnailLogger | undefined,
  ) {
    this.setting = enabled;
    this.state = initialThumbnailBackfillState(this.drawing);
    this.publicPhase = publicThumbnailBackfillPhase(this.state.phase);
    this.drawSink = {
      log: (message) => logger?.log(message),
      logError: (message) => logger?.logError(message),
      notify: (draw) => this.drawListeners.notify(draw),
    };
  }

  /** @internal The client's thumbnails, from its construction options. */
  static fromOptions(
    options: {
      readonly thumbnailRenderer?: BlobThumbnailRenderer | undefined;
      readonly thumbnailsEnabled?: boolean | undefined;
    },
    logger?: ThumbnailLogger | undefined,
  ): Thumbnails {
    return new Thumbnails(
      options.thumbnailRenderer ?? null,
      options.thumbnailsEnabled ?? true,
      logger,
    );
  }

  /** The device setting, whether or not this host can draw. */
  get enabled(): boolean {
    return this.setting;
  }

  /** The backfill's progress for the open database. */
  get backfill(): ThumbnailBackfillPhase {
    return this.publicPhase;
  }

  /** Whether a database backend is currently bound and its cache can be cleared. */
  get canClear(): boolean {
    return this.backend !== null;
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.setting) return;
    this.setting = enabled;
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
   * the cache was cleared, or none is open, so a read made before then is out
   * of date.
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
    if (!this.backend) return null;
    return this.backend.read(storageKey, size);
  }

  /**
   * Removes every cached thumbnail for the open database, announces a cache
   * reset (`null`), and starts a fresh backfill pass when generation is on.
   */
  async clear(): Promise<number> {
    const target = this.backend;
    if (!target) return 0;
    this.send({ type: "stopped" });
    let notifiedReset = false;
    const stopWatching = this.changeListeners.subscribe((storageKey) => {
      if (storageKey === null) notifiedReset = true;
    });
    try {
      return await target.clear();
    } finally {
      stopWatching();
      if (this.backend === target) {
        if (!notifiedReset) {
          this.changeListeners.notify(null);
        }
        if (this.drawing) {
          this.requestBackfill();
        }
      }
    }
  }

  /**
   * Binds the active engine thumbnail backend for an open database and returns
   * a cleanup handle that unbinds only if this backend is still current.
   */
  bindBackend(databaseKey: string, backend: ThumbnailBackend): () => void {
    const hadBackend = this.backend !== null;
    this.unsubscribeBackendChanges?.();
    this.backend = backend;
    this.unsubscribeBackendChanges = backend.subscribeChanges((storageKey) => {
      if (this.backend === backend) {
        this.changeListeners.notify(storageKey);
      }
    });
    const boundKey = `${databaseKey}#${this.nextBackendToken}`;
    this.nextBackendToken += 1;
    const prevPhase = this.state.phase;
    this.send({ databaseKey: boundKey, type: "databaseChanged" });
    if (!hadBackend && this.state.phase === prevPhase) {
      this.backfillListeners.notify();
    }
    this.changeListeners.notify(null);
    return () => {
      if (this.backend !== backend) return;
      this.unbindBackend();
    };
  }

  /**
   * @internal Ends the current scope's drawing: any pass stops. Like
   * `Tearleads.dispose()`, which the app calls at every identity change, it
   * leaves the facade usable: the next identity's database starts a pass, and
   * should the change fail, a request still runs one here.
   */
  dispose(): void {
    this.send({ type: "stopped" });
  }

  private unbindBackend(): void {
    const hadBackend = this.backend !== null;
    this.unsubscribeBackendChanges?.();
    this.unsubscribeBackendChanges = null;
    this.backend = null;
    const prevPhase = this.state.phase;
    this.send({ databaseKey: null, type: "databaseChanged" });
    if (hadBackend && this.state.phase === prevPhase) {
      this.backfillListeners.notify();
    }
    this.changeListeners.notify(null);
  }

  private get drawing(): boolean {
    return this.setting && this.renderer !== null;
  }

  private send(event: ThumbnailBackfillEvent): void {
    const previous = this.state;
    const transition = transitionThumbnailBackfill(previous, event);
    this.state = transition.state;
    const phaseChanged = transition.state.phase !== previous.phase;
    if (phaseChanged) {
      this.publicPhase = publicThumbnailBackfillPhase(transition.state.phase);
    }
    for (const effect of transition.effects) this.run(effect);
    if (phaseChanged) this.backfillListeners.notify();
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
    const backend = this.backend;
    const renderer = this.renderer;
    if (!backend || !renderer || signal.aborted) return;
    try {
      await backend.runBackfillPass({
        onProgress: (done, total) => {
          if (!signal.aborted) {
            this.send({ done, run, total, type: "progressed" });
          }
        },
        renderer,
        signal,
        startDraws: (trigger) => createThumbnailDrawRun(trigger, this.drawSink),
      });
    } catch {
      // Closed engine or transient query errors settle quietly until the next trigger.
    }
  }
}
