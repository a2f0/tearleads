type MswServerEventPredicate = (event: Record<string, unknown>) => boolean;

interface MswEventDropRule {
  droppedCount: number;
  predicate: MswServerEventPredicate;
  remainingCount: number;
}

const eventDropRules: MswEventDropRule[] = [];

/**
 * Test-only fault injection for the MSW websocket router.
 *
 * The production sync contract must tolerate a missed websocket invalidation:
 * websocket events are hints to pull, not the durable source of document data.
 * Regression tests use this hook to drop one matching server event after the
 * writer has successfully committed over HTTP, then assert an explicit refresh
 * or open path can still recover the committed remote state.
 */
export function dropNextMswServerEventWhere(
  predicate: MswServerEventPredicate,
): () => number {
  const rule: MswEventDropRule = {
    droppedCount: 0,
    predicate,
    remainingCount: 1,
  };
  eventDropRules.push(rule);
  return () => rule.droppedCount;
}

/**
 * Drops every server event `predicate` matches until `stop` runs, as a broker
 * that loses hints while every socket stays open would. `dropped` counts them.
 * Disposing the handle stops it too, so a test that throws first cannot leave
 * the rule behind.
 */
export function dropMswServerEventsWhere(predicate: MswServerEventPredicate): {
  readonly dropped: () => number;
  readonly stop: () => void;
  readonly [Symbol.dispose]: () => void;
} {
  const rule: MswEventDropRule = {
    droppedCount: 0,
    predicate,
    remainingCount: Number.POSITIVE_INFINITY,
  };
  eventDropRules.push(rule);
  const stop = () => {
    const index = eventDropRules.indexOf(rule);
    if (index >= 0) eventDropRules.splice(index, 1);
  };
  return {
    dropped: () => rule.droppedCount,
    stop,
    [Symbol.dispose]: stop,
  };
}

/** Whether a drop rule consumes `event`, counting it against that rule. */
export function shouldDropMswServerEvent(
  event: Record<string, unknown>,
): boolean {
  // Evaluate before access_changed/document routing so a test can suppress the
  // exact server event it is modeling as missed by the websocket transport.
  for (const [index, rule] of eventDropRules.entries()) {
    if (!rule.predicate(event)) {
      continue;
    }
    rule.droppedCount += 1;
    rule.remainingCount -= 1;
    if (rule.remainingCount <= 0) {
      eventDropRules.splice(index, 1);
    }
    return true;
  }

  return false;
}

export function clearMswServerEventDropRules(): void {
  eventDropRules.length = 0;
}
