import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type ReactNode,
  type SetStateAction,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/**
 * What a host's status bar shows for its content: `null` while nothing has
 * claimed the bar, otherwise the claimant's `content`, which may itself be
 * empty. A claimed bar keeps its height either way. `owner` identifies the
 * claimant, so only its own release clears the bar.
 */
export type WindowStatusBarRegistration = {
  readonly content: ReactNode;
  readonly owner: object;
} | null;

type SetWindowStatusBarRegistration = Dispatch<
  SetStateAction<WindowStatusBarRegistration>
>;

/*
 * Two contexts, so content that changes often (a progress count) re-renders
 * only the bar that reads it: the claimant reads the stable setter, and the
 * host shell around the bar renders the provider's children, which a state
 * change here does not re-render.
 */
const WindowStatusBarRegistrationContext =
  createContext<WindowStatusBarRegistration>(null);
const SetWindowStatusBarRegistrationContext =
  createContext<SetWindowStatusBarRegistration | null>(null);

export function WindowStatusBarProvider({ children }: PropsWithChildren) {
  const [registration, setRegistration] =
    useState<WindowStatusBarRegistration>(null);

  return (
    <SetWindowStatusBarRegistrationContext.Provider value={setRegistration}>
      <WindowStatusBarRegistrationContext.Provider value={registration}>
        {children}
      </WindowStatusBarRegistrationContext.Provider>
    </SetWindowStatusBarRegistrationContext.Provider>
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
 * The latest claimant shows its content. A claimant's release clears the bar
 * only while the claim is still its own, so one claimant unmounting never
 * clears another's.
 *
 * Registering in layout effects puts the bar on screen in the same frame as
 * the content that claims it, instead of a frame later.
 */
export function useWindowStatusBar(content: ReactNode): void {
  const setRegistration = useContext(SetWindowStatusBarRegistrationContext);
  const ownerRef = useRef<object>({});

  useLayoutEffect(() => {
    setRegistration?.({ content, owner: ownerRef.current });
  }, [content, setRegistration]);

  // Releasing stays in its own effect so a content change swaps the content
  // without dropping the bar for a render in between.
  useLayoutEffect(() => {
    if (!setRegistration) {
      return;
    }
    const owner = ownerRef.current;
    return () =>
      setRegistration((current) => (current?.owner === owner ? null : current));
  }, [setRegistration]);
}
