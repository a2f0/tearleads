import { useState } from "react";

/**
 * Latches `revision` while `defer` is true so background refresh signals wait
 * for an in-flight request to publish before triggering one trailing reload.
 */
export function useSettledRevision(revision: number, defer: boolean): number {
  const [settled, setSettled] = useState(revision);
  if (!defer && settled !== revision) {
    setSettled(revision);
  }
  return settled;
}
