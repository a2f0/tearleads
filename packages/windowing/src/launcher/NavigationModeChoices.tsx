import { useId } from "react";
import type { NavigationMode } from "./navigationMode";
import { useNavigationModeChooser } from "./useNavigationModeChooser";
import "./NavigationModeChoices.css";

// The names NavigationModeSwitch uses ("Switch to iPad / mobile layout"),
// capitalized to stand alone as radio labels.
const CHOICES = [
  { label: "Windowed", mode: "windowed" },
  { label: "iPad / mobile", mode: "routed" },
] as const satisfies readonly { label: string; mode: NavigationMode }[];

interface NavigationModeChoicesProps {
  /**
   * Offer windows even where they do not suit the screen, such as when the
   * host fixes the windowed layout.
   */
  allowWindowed?: boolean | undefined;
  /**
   * Classes for the group. They replace the default `navigation-mode-choices`
   * styling, so a host's own settings styles apply alone.
   */
  className?: string | undefined;
  /** The layout showing, which starts checked. */
  mode: NavigationMode;
}

/**
 * The layout as a settings choice: a "Layout" group of radio buttons, windowed
 * or iPad / mobile (routed), with the layout showing checked. Picking one
 * records it as the user's choice with the nearest
 * {@link NavigationModeOverrideProvider}, as {@link NavigationModeSwitch} does,
 * and it renders wherever that switch does.
 */
export function NavigationModeChoices({
  allowWindowed = false,
  className,
  mode,
}: NavigationModeChoicesProps) {
  const name = useId();
  const choose = useNavigationModeChooser(mode, allowWindowed);
  if (!choose) {
    return null;
  }

  return (
    <fieldset className={className ?? "navigation-mode-choices"}>
      <legend>Layout</legend>
      {CHOICES.map((choice) => (
        <label key={choice.mode}>
          <input
            checked={choice.mode === mode}
            name={name}
            onChange={() => choose(choice.mode)}
            type="radio"
            value={choice.mode}
          />
          {choice.label}
        </label>
      ))}
    </fieldset>
  );
}
