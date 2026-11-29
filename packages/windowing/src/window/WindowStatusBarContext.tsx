import {
  createContext,
  type PropsWithChildren,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { sameWindowItem, useWindowItemRegistry } from "./useWindowItemRegistry";

/**
 * What a host's status bar shows for its content: `null` while nothing has
 * claimed the bar, otherwise the current claimant's `content`, which may itself
 * be empty. A claimed bar keeps its height either way.
 */
export type WindowStatusBarRegistration = {
  readonly content: ReactNode;
} | null;

interface WindowStatusBarClaim {
  readonly content: ReactNode;
}

interface WindowStatusBarClaims {
  readonly claim: (id: object, claim: WindowStatusBarClaim) => void;
  readonly release: (id: object) => void;
}

/*
 * Two contexts, so content that changes often (a progress count) re-renders
 * only the bar that reads it: claimants read the stable claim and release
 * callbacks, and the host shell around the bar renders the provider's
 * children, which a state change here does not re-render.
 */
const WindowStatusBarRegistrationContext =
  createContext<WindowStatusBarRegistration>(null);
const WindowStatusBarClaimsContext =
  createContext<WindowStatusBarClaims | null>(null);

// The registry keeps claims in the order they were first made, and a claim's
// content updates in place, so the last mounted claimant is the last entry.
function selectCurrentClaim(
  claims: ReadonlyMap<object, WindowStatusBarClaim>,
): WindowStatusBarRegistration {
  let current: WindowStatusBarClaim | null = null;
  for (const claim of claims.values()) {
    current = claim;
  }
  return current;
}

export function WindowStatusBarProvider({ children }: PropsWithChildren) {
  const { items, registerItem, unregisterItem } =
    useWindowItemRegistry<WindowStatusBarClaim>(sameWindowItem);
  const registration = useMemo(() => selectCurrentClaim(items), [items]);
  const claims = useMemo(
    () => ({ claim: registerItem, release: unregisterItem }),
    [registerItem, unregisterItem],
  );

  return (
    <WindowStatusBarClaimsContext.Provider value={claims}>
      <WindowStatusBarRegistrationContext.Provider value={registration}>
        {children}
      </WindowStatusBarRegistrationContext.Provider>
    </WindowStatusBarClaimsContext.Provider>
  );
}

/** The status bar's current registration, for a host that draws the bar. */
export function useWindowStatusBarRegistration(): WindowStatusBarRegistration {
  return useContext(WindowStatusBarRegistrationContext);
}

/**
 * Claim the host's status bar while mounted and show `content` in it. The bar
 * stays on screen at its fixed height for as long as the caller is mounted,
 * even while `content` is `null`, so status that comes and goes (an indexing
 * progress bar, say) never resizes the content above it. Keep `content`
 * reference-stable (for example with `useMemo`) so the bar re-renders only
 * when it changes.
 *
 * The windowed and routed shells both draw the bar. Content renders in the
 * host's chrome, outside the app's own boundary, so it must not read context
 * that only the app's content tree provides. Outside a host this is inert.
 *
 * Claims stack: the claimant mounted last shows its content, and when it
 * unmounts the bar returns to the claim before it. Each claimant updates and
 * releases only its own claim.
 *
 * Claiming in layout effects puts the bar on screen in the same frame as the
 * content that claims it, instead of a frame later.
 */
export function useWindowStatusBar(content: ReactNode): void {
  const claims = useContext(WindowStatusBarClaimsContext);
  const idRef = useRef<object>({});

  useLayoutEffect(() => {
    claims?.claim(idRef.current, { content });
  }, [claims, content]);

  // Releasing stays in its own effect so a content change swaps the content
  // in place without dropping the claim for a render in between.
  useLayoutEffect(() => {
    if (!claims) {
      return;
    }
    const id = idRef.current;
    return () => claims.release(id);
  }, [claims]);
}
