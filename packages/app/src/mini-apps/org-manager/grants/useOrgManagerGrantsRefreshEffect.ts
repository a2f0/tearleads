import { useEffect, useRef } from "react";
import type { RefreshBehaviorOptions } from "../refresh";

interface OrgManagerGrantsRefreshInput {
  readonly enabled: boolean;
  readonly readModelCursor: string | null;
  readonly refreshGrants: (options?: RefreshBehaviorOptions) => Promise<void>;
  readonly scopeKey: string;
  readonly visible: boolean;
}

export function useOrgManagerGrantsRefreshEffect(
  input: OrgManagerGrantsRefreshInput,
): void {
  const grantsVisible = input.enabled && input.visible;
  const wasGrantsVisibleRef = useRef(false);
  const previousReadModelCursorRef = useRef(input.readModelCursor);
  const previousScopeKeyRef = useRef(input.scopeKey);

  useEffect(() => {
    const wasGrantsVisible = wasGrantsVisibleRef.current;
    const previousReadModelCursor = previousReadModelCursorRef.current;
    const previousScopeKey = previousScopeKeyRef.current;
    wasGrantsVisibleRef.current = grantsVisible;
    previousReadModelCursorRef.current = input.readModelCursor;
    previousScopeKeyRef.current = input.scopeKey;

    if (!grantsVisible) {
      return;
    }
    // Continuous read-model demand owns remote reconciliation. View entry, a
    // cursor change, and an organization switch (which clears the projection)
    // each repaint grants from the local projection. Without the scope check a
    // switch between two organizations that both have a null cursor would leave
    // grants stuck pending until a manual refresh. Cursor-only updates while
    // already viewing Grants run quietly so global `loading` does not flash.
    const enteredOrSwitchedScope =
      !wasGrantsVisible || previousScopeKey !== input.scopeKey;
    if (enteredOrSwitchedScope) {
      void input.refreshGrants();
    } else if (previousReadModelCursor !== input.readModelCursor) {
      void input.refreshGrants({ clearError: false, manageLoading: false });
    }
  }, [
    grantsVisible,
    input.readModelCursor,
    input.refreshGrants,
    input.scopeKey,
  ]);
}
