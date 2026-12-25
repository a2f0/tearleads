import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  IDLE_QUEUE_READ_LOOP,
  type QueueReadLoopEvent,
  transitionQueueReadLoop,
} from "./queueReadLoopMachine";
import {
  getQueueItems,
  INITIAL_QUEUE_READ,
  type QueueReadEvent,
  type QueueReadState,
  transitionQueueRead,
} from "./queueReadMachine";

export interface QueueReadWatchOptions {
  /**
   * Request the store's fuller read mode (such as what each waiting folder
   * holds back for) while this watch stays active.
   */
  readonly detailed?: boolean;
}

/**
 * One durable SDK queue, read for every view of one domain scope: the Sync
 * Status tray app, the System Monitor report, and the Explorer panels share
 * one store, so a burst of sync activity costs one read per coalescing window
 * however many of them are open.
 */
export interface QueueReadStore<TSource, TItem> {
  getSnapshot: () => QueueReadState<TItem>;
  /** Re-read at once, for Refresh; ignored while nothing watches. */
  readNow: () => void;
  subscribe: (listener: () => void) => () => void;
  /**
   * Deduplicated engine-driven refresh hook: tracks the latest Rust
   * `"sync-queues"` revision seen on this store instance and runs one
   * `readNow()` whenever the revision advances. Passing `null` resets the
   * cursor when the engine closes.
   */
  syncEngineRevision: (revision: number | null) => void;
  /**
   * Keep the queue current, reading it with `source`, until the returned
   * function is called. The first watch, a watch with a source other than
   * the one being read, and the first `detailed` watch read at once; the
   * newest watch's source is read. While anything watches, the store follows
   * its change signals itself.
   */
  watch: (source: TSource, options?: QueueReadWatchOptions) => () => void;
}

export interface QueueReadStoreOptions<TSource, TItem> {
  /** The quiet period a change signal waits for, so a burst reads once. */
  readonly coalesceMs: number;
  readonly read: (
    source: TSource,
    options: { readonly detailed: boolean },
  ) => Promise<ReadonlyArray<TItem>>;
  /** Subscribe to every signal that can change the queue. */
  readonly subscribeToChanges: (onChange: () => void) => () => void;
}

// Whether two states show the same thing; they may differ only in read tag.
function looksTheSame<TItem>(
  left: QueueReadState<TItem>,
  right: QueueReadState<TItem>,
): boolean {
  return (
    left.status === right.status &&
    getQueueItems(left) === getQueueItems(right) &&
    (left.status === "failed" ? left.message : null) ===
      (right.status === "failed" ? right.message : null)
  );
}

function createEngineRevisionTracker() {
  let lastRevision: number | null = null;
  return {
    reset() {
      lastRevision = null;
    },
    sync(revision: number | null, onAdvance: () => void) {
      if (revision === null) {
        lastRevision = null;
        return;
      }
      const previous = lastRevision;
      lastRevision = revision;
      if (previous !== null && previous !== revision) {
        onAdvance();
      }
    },
  };
}

function createListenerRegistry() {
  const listeners = new Set<() => void>();
  return {
    notify() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createWatchRegistry<TSource>() {
  // Open watches, oldest first; the newest one's source is read.
  const watches: Array<{
    readonly detailed: boolean;
    readonly source: TSource;
  }> = [];
  return {
    add(source: TSource, detailed: boolean) {
      const entry = { detailed, source };
      const previousSource = watches.at(-1)?.source;
      const wasDetailed = watches.some((watch) => watch.detailed);
      watches.push(entry);
      return {
        entry,
        shouldReadNow: previousSource !== source || (detailed && !wasDetailed),
      };
    },
    currentSource: () => watches.at(-1)?.source,
    hasDetailed: () => watches.some((watch) => watch.detailed),
    isEmpty: () => watches.length === 0,
    remove(entry: { readonly detailed: boolean; readonly source: TSource }) {
      watches.splice(watches.indexOf(entry), 1);
    },
  };
}

export function createQueueReadStore<TSource, TItem>(
  options: QueueReadStoreOptions<TSource, TItem>,
): QueueReadStore<TSource, TItem> {
  let state: QueueReadState<TItem> = INITIAL_QUEUE_READ;
  // What views read: the newest state that changed what they show, so a read
  // starting (which only retags the state) does not re-render views.
  let published: QueueReadState<TItem> = state;
  const listeners = createListenerRegistry();
  let loop = IDLE_QUEUE_READ_LOOP;
  const watches = createWatchRegistry<TSource>();
  let stopFollowingChanges: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const engineRevisions = createEngineRevisionTracker();

  function dispatch(event: QueueReadEvent<TItem>) {
    const next = transitionQueueRead(state, event);
    if (next === state) return;
    state = next;
    if (looksTheSame(published, next)) return;
    published = next;
    listeners.notify();
  }

  function step(event: QueueReadLoopEvent) {
    const previous = loop;
    loop = transitionQueueReadLoop(loop, event);
    if (previous.status === "waiting" && loop.status !== "waiting") {
      clearTimeout(timer);
      timer = undefined;
    }
    if (loop.status === "waiting" && previous.status !== "waiting") {
      timer = setTimeout(
        () => step({ type: "delay-elapsed" }),
        options.coalesceMs,
      );
    }
    const source = watches.currentSource();
    // Requests are only made while watched, so a started read has a source.
    if (
      loop.status === "reading" &&
      loop.reads !== previous.reads &&
      source !== undefined
    )
      void read(source, loop.reads);
  }

  async function read(source: TSource, request: number) {
    dispatch({ read: request, type: "read-started" });
    try {
      const items = await options.read(source, {
        detailed: watches.hasDetailed(),
      });
      // Every watch in this scope reads the same database, so a result is
      // kept whichever watch's source produced it.
      dispatch({ items, read: request, type: "read-finished" });
    } catch (error) {
      if (source === watches.currentSource())
        dispatch({
          message: unknownErrorMessage(error),
          read: request,
          type: "read-failed",
        });
      // A failure from a source no longer read (a reopened database, or a
      // closed view's handle) is dropped, and the current source reads next,
      // so the views still watching never wait on a failure they cannot see.
      else if (!watches.isEmpty()) step({ immediate: true, type: "requested" });
    } finally {
      step({ type: "read-settled", watched: !watches.isEmpty() });
    }
  }

  function onChange() {
    if (!watches.isEmpty()) step({ immediate: false, type: "requested" });
  }

  return {
    getSnapshot: () => published,
    readNow() {
      if (!watches.isEmpty()) step({ immediate: true, type: "requested" });
    },
    subscribe: listeners.subscribe,
    syncEngineRevision(revision) {
      engineRevisions.sync(revision, () => {
        if (!watches.isEmpty()) step({ immediate: true, type: "requested" });
      });
    },
    watch(source, watchOptions) {
      const { entry, shouldReadNow } = watches.add(
        source,
        watchOptions?.detailed === true,
      );
      stopFollowingChanges ??= options.subscribeToChanges(onChange);
      if (shouldReadNow) step({ immediate: true, type: "requested" });
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        watches.remove(entry);
        if (!watches.isEmpty()) return;
        // An unwatched queue keeps its rows but stops reading; the next watch
        // reads at once.
        stopFollowingChanges?.();
        stopFollowingChanges = null;
        engineRevisions.reset();
        step({ type: "unwatched" });
      };
    },
  };
}
