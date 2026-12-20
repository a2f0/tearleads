import { useCallback, useState } from "react";

/**
 * Wraps a document's attach function and tells whether a call failed since the
 * last one started, so the document can say that a file is not attached. A call
 * that overlaps another one and works does not hide that the other one failed:
 * its file is still missing. Each function keeps its own failure, so one that
 * arrives late from the document shown before touches no other document.
 * `reportAttachFailed` is for a file that cannot even be read for the call.
 */
export function useWatchedAttach<Args extends ReadonlyArray<unknown>>(
  attach: (...args: Args) => void | Promise<void>,
): {
  readonly attach: (...args: Args) => Promise<void>;
  readonly attachFailed: boolean;
  readonly reportAttachFailed: () => void;
} {
  const [failed, setFailed] = useState<ReadonlySet<unknown>>(new Set());
  const reportAttachFailed = useCallback(
    () => setFailed((known) => new Set(known).add(attach)),
    [attach],
  );
  const watched = useCallback(
    async (...args: Args) => {
      setFailed((known) => new Set([...known].filter((f) => f !== attach)));
      try {
        await attach(...args);
      } catch (error) {
        reportAttachFailed();
        throw error;
      }
    },
    [attach, reportAttachFailed],
  );
  return {
    attach: watched,
    attachFailed: failed.has(attach),
    reportAttachFailed,
  };
}
