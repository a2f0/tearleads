import { useCallback, useState } from "react";

/**
 * Wraps a document's attach function and tells whether its last call failed,
 * so the document can say that the file is not attached. The failure belongs to
 * that function: another document's store starts without one.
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
