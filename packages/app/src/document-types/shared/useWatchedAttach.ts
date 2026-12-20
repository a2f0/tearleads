import { useCallback, useState } from "react";

/**
 * Wraps a document's attach function and tells whether a call failed since the
 * last one started, so the document can say that a file is not attached. A call
 * that overlaps another one and works does not hide that the other one failed:
 * its file is still missing. The failure belongs to that function, so another
 * document's store starts without one.
 */
export function useWatchedAttach<Args extends ReadonlyArray<unknown>>(
  attach: (...args: Args) => void | Promise<void>,
): {
  readonly attach: (...args: Args) => Promise<void>;
  readonly attachFailed: boolean;
} {
  const [failed, setFailed] = useState<{ readonly attach: unknown } | null>(
    null,
  );
  const watched = useCallback(
    async (...args: Args) => {
      setFailed(null);
      try {
        await attach(...args);
      } catch (error) {
        setFailed({ attach });
        throw error;
      }
    },
    [attach],
  );
  return { attach: watched, attachFailed: failed?.attach === attach };
}
