import type { PropsWithChildren } from "react";
import {
  CaretDownIcon,
  CaretRightIcon,
} from "../../components/icons/themedIcons";
import { classNames } from "../../components/shared/classNames";
import "./CompactDrawerToggle.css";

/**
 * Shared disclosure button for compact mobile document footers (note
 * attachments tray, file details tray). Carries the 44px touch target, caret
 * glyph, hover surface, and focus ring so every compact footer bar behaves as
 * one chrome primitive.
 */
export function CompactDrawerToggle({
  children,
  className,
  controlsId,
  expanded,
  onToggle,
}: PropsWithChildren<{
  readonly className?: string | undefined;
  readonly controlsId: string;
  readonly expanded: boolean;
  readonly onToggle?: (() => void) | undefined;
}>) {
  const CaretIcon = expanded ? CaretDownIcon : CaretRightIcon;
  return (
    <button
      aria-controls={expanded ? controlsId : undefined}
      aria-expanded={expanded}
      className={classNames("compact-drawer-toggle", className)}
      onClick={onToggle}
      type="button"
    >
      <CaretIcon
        aria-hidden
        className="compact-drawer-toggle-caret"
        size={16}
      />
      {children}
    </button>
  );
}
