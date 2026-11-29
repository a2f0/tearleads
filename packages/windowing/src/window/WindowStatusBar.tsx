import "./WindowStatusBar.css";
import { useWindowStatusBarRegistration } from "./WindowStatusBarContext";

type WindowStatusBarState = "collapsed" | "hidden" | "shown";

function resolveWindowStatusBarState(
  claimed: boolean,
  text: string | undefined,
  visible: boolean,
): WindowStatusBarState {
  if (!visible) {
    return "hidden";
  }
  return claimed || text ? "shown" : "collapsed";
}

export function WindowStatusBar({
  text,
  visible = true,
}: {
  text?: string;
  visible?: boolean;
}) {
  const registration = useWindowStatusBarRegistration();
  const state = resolveWindowStatusBarState(
    registration !== null,
    text,
    visible,
  );
  /*
   * The bar holds what content claimed it with (see `useWindowStatusBar`),
   * then the window's transient messages. Claimed, it stays shown at its fixed
   * height whether or not either has anything to say.
   *
   * The message's live region stays mounted while the bar collapses. A
   * `role="status"` region only announces when text changes on an element
   * already in the DOM, so mounting the region together with its first message
   * loses the announcement. Claimed content sits outside the region, so a
   * progress count that ticks does not announce every tick. An unclaimed bar
   * collapses when it has no message because an empty one would hold
   * `--window-bar-height` of `--color-muted` directly above the equally-muted
   * taskbar, reading as a dead grey band rather than window chrome.
   *
   * Hiding the status bar drops the claimed content and hides the visible band,
   * but the region stays mounted and the message stays in it, visually hidden,
   * so announcements such as the keyboard move and resize instructions still
   * reach assistive technology.
   */
  return (
    <div className={`window-statusbar window-statusbar--${state}`}>
      {registration && state !== "hidden" ? (
        <div className="window-statusbar-content">{registration.content}</div>
      ) : null}
      <div
        aria-live="polite"
        className="window-statusbar-message"
        role="status"
      >
        {text}
      </div>
    </div>
  );
}
