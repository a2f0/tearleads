import { makeFetchTransport } from "@sentry/browser";
import type {
  ClientOptions,
  ClientReportEnvelope,
  ErrorEvent,
  Event,
} from "@sentry/core";
import { createSentryEventBudget } from "./budget";
import { fetchWithTimeout } from "./fetch";

type SentryTransport = ReturnType<ClientOptions["transport"]>;
type SentryItem = Parameters<SentryTransport["send"]>[0][1][number];

export interface DiscardReportCollector {
  record(): void;
  take(): ClientReportEnvelope | undefined;
}

export interface ScopedSentryTransportOptions {
  readonly budgetResetMs?: number | undefined;
  readonly createDiscards?: (() => DiscardReportCollector) | undefined;
  readonly sanitize: (event: Event) => ErrorEvent | null;
  readonly volatileTags?: ReadonlySet<string> | undefined;
}

function isEventItem(item: SentryItem): item is [{ type: "event" }, Event] {
  return item[0].type === "event";
}

/** Nothing except rebuilt error envelopes can leave this boundary. */
function rebuiltEventItems(
  envelope: Parameters<SentryTransport["send"]>[0],
  sanitize: (event: Event) => ErrorEvent | null,
  admitEvent: ReturnType<typeof createSentryEventBudget>,
  discards: DiscardReportCollector | undefined,
): Array<[{ type: "event" }, Event]> {
  const items: Array<[{ type: "event" }, Event]> = [];
  for (const item of envelope[1]) {
    if (!isEventItem(item)) continue;
    const event = sanitize(item[1]);
    if (event && admitEvent(event)) items.push([{ type: "event" }, event]);
    else if (event) discards?.record();
  }
  return items;
}

export function createScopedSentryTransport(
  transportOptions: ScopedSentryTransportOptions,
): ClientOptions["transport"] {
  return (options) => {
    const admitEvent = createSentryEventBudget(
      transportOptions.budgetResetMs,
      transportOptions.volatileTags,
    );
    const discards = transportOptions.createDiscards?.();
    const transport = makeFetchTransport(options, (url, init) =>
      fetchWithTimeout(url, {
        ...init,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }),
    );
    return {
      async flush(timeout) {
        const report = discards?.take();
        // send registers in the transport buffer synchronously. Let flush bound
        // the entire drain rather than waiting for a report before its timeout.
        if (report) void transport.send(report).then(undefined, () => {});
        return transport.flush(timeout);
      },
      send(envelope) {
        const items = rebuiltEventItems(
          envelope,
          transportOptions.sanitize,
          admitEvent,
          discards,
        );
        return items.length
          ? transport.send([
              {
                event_id:
                  items[0]?.[1].event_id ??
                  crypto.randomUUID().replaceAll("-", ""),
                sent_at: new Date().toISOString(),
              },
              items,
            ])
          : Promise.resolve({});
      },
    };
  };
}
