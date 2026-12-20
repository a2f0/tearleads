import type { DomainScope } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";

/** The last failed attach of each document, by local id. */
function createFailedAttaches() {
  const listeners = new Set<() => void>();
  const failures = new Map<string, object>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    get: (localId: string) => failures.get(localId),
    report(localId: string) {
      failures.set(localId, {});
      emit();
    },
    /** Forgets `failure`, unless another attach failed after it. */
    resolve(localId: string, failure: object | undefined) {
      if (!failure || failures.get(localId) !== failure) return;
      failures.delete(localId);
      emit();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type FailedAttaches = ReturnType<typeof createFailedAttaches>;

const failedByScope = new WeakMap<DomainScope, FailedAttaches>();

function getOrCreateFailedAttaches(scope: DomainScope): FailedAttaches {
  const existing = failedByScope.get(scope);
  if (existing) return existing;
  const created = createFailedAttaches();
  failedByScope.set(scope, created);
  return created;
}

/**
 * Wraps a document's attach function and tells whether a call failed and none
 * that started later worked, so the document can say that a file is not attached.
 *
 * A missing file must stay visible. So a call that works does not hide that an
 * overlapping one failed, and a document says so again when the user comes back
 * to it, until an attach works there or the app closes. The failure is kept
 * under the document's local id: its store, and with it `attach`, is a new one
 * each time the document is opened. No other document or account shows it.
 *
 * `reportAttachFailed` is for a file that cannot even be read for the call.
 */
export function useWatchedAttach<Args extends ReadonlyArray<unknown>>(
  localId: string,
  attach: (...args: Args) => void | Promise<void>,
): {
  readonly attach: (...args: Args) => Promise<void>;
  readonly attachFailed: boolean;
  readonly reportAttachFailed: () => void;
} {
  const { domainScope } = useTearleadsRuntime().state;
  const failed = getOrCreateFailedAttaches(domainScope);
  const attachFailed = useTearleadsExternalValue(
    failed.subscribe,
    () => failed.get(localId) !== undefined,
  );
  const reportAttachFailed = useCallback(
    () => failed.report(localId),
    [failed, localId],
  );
  const watched = useCallback(
    async (...args: Args) => {
      const before = failed.get(localId);
      try {
        await attach(...args);
      } catch (error) {
        reportAttachFailed();
        throw error;
      }
      failed.resolve(localId, before);
    },
    [attach, failed, localId, reportAttachFailed],
  );
  return { attach: watched, attachFailed, reportAttachFailed };
}
