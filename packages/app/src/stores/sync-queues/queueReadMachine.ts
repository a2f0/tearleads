import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  QueueItemsSource,
  QueueReadEventKind,
  QueueReadStatus,
} from "@tearleads/core";

/**
 * One of the SDK's durable queues (writes or downloads) as a queue-read store
 * last read it in one domain scope, tagged with the newest read so only that
 * read may settle it.
 *
 * - `loading`: the queue has not been read in this scope yet.
 * - `ready`: the newest settled read succeeded.
 * - `failed`: the newest settled read threw; `items` keeps the last rows.
 */
export type QueueReadState<TItem> =
  | { readonly read: number; readonly status: "loading" }
  | {
      readonly items: ReadonlyArray<TItem>;
      readonly read: number;
      readonly status: "ready";
    }
  | {
      readonly items: ReadonlyArray<TItem>;
      readonly message: string;
      readonly read: number;
      readonly status: "failed";
    };

export type QueueReadEvent<TItem> =
  | { readonly read: number; readonly type: "read-started" }
  | {
      readonly items: ReadonlyArray<TItem>;
      readonly read: number;
      readonly type: "read-finished";
    }
  | {
      readonly message: string;
      readonly read: number;
      readonly type: "read-failed";
    };

export const INITIAL_QUEUE_READ: QueueReadState<never> = {
  read: 0,
  status: "loading",
};

const NO_ITEMS: ReadonlyArray<never> = [];

/** The rows the newest settled read left, or none before the first. */
export function getQueueItems<TItem>(
  state: QueueReadState<TItem>,
): ReadonlyArray<TItem> {
  return state.status === "loading" ? NO_ITEMS : state.items;
}

function encodeQueueReadStatus<TItem>(
  state: QueueReadState<TItem>,
): QueueReadStatus {
  switch (state.status) {
    case "loading":
      return QueueReadStatus.LOADING;
    case "ready":
      return QueueReadStatus.READY;
    case "failed":
      return QueueReadStatus.FAILED;
  }
}

function encodeQueueReadEventKind<TItem>(
  event: QueueReadEvent<TItem>,
): QueueReadEventKind {
  switch (event.type) {
    case "read-started":
      return QueueReadEventKind.READ_STARTED;
    case "read-finished":
      return QueueReadEventKind.READ_FINISHED;
    case "read-failed":
      return QueueReadEventKind.READ_FAILED;
  }
}

function resolveQueueItems<TItem>(
  state: QueueReadState<TItem>,
  event: QueueReadEvent<TItem>,
  source: QueueItemsSource,
): ReadonlyArray<TItem> {
  if (source === QueueItemsSource.USE_EVENT && event.type === "read-finished") {
    return event.items;
  }
  if (source === QueueItemsSource.KEEP_STATE) {
    return getQueueItems(state);
  }
  return NO_ITEMS;
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for ignored events. A read starting does not change what a view shows. Only
 * the newest read may settle the state.
 *
 * | state \ event | read-started   | read-finished (newest) | read-failed (newest) |
 * | ------------- | -------------- | ---------------------- | -------------------- |
 * | loading       | loading (read) | ready                  | failed, no rows      |
 * | ready         | ready (read)   | ready                  | failed, same rows    |
 * | failed        | failed (read)  | ready                  | failed, same rows    |
 */
export function transitionQueueRead<TItem>(
  state: QueueReadState<TItem>,
  event: QueueReadEvent<TItem>,
): QueueReadState<TItem> {
  const response = getRustSliceViewModelClient().transitionQueueRead({
    currentMessage: state.status === "failed" ? state.message : "",
    currentRead: state.read,
    eventKind: encodeQueueReadEventKind(event),
    eventMessage: event.type === "read-failed" ? event.message : "",
    eventRead: event.read,
    status: encodeQueueReadStatus(state),
  });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case QueueReadStatus.LOADING:
      return { read: response.read, status: "loading" };
    case QueueReadStatus.READY:
      return {
        items: resolveQueueItems(state, event, response.itemsSource),
        read: response.read,
        status: "ready",
      };
    case QueueReadStatus.FAILED:
      return {
        items: resolveQueueItems(state, event, response.itemsSource),
        message: response.message,
        read: response.read,
        status: "failed",
      };
    default:
      throw new Error(`Unexpected queue read status: ${response.status}`);
  }
}
