import type { ComponentProps } from "react";
import { DotsThreeVerticalIcon } from "../../icons/themedIcons";
import { classNames } from "../../shared/classNames";
import "./MiniAppRowActionsButton.css";

/**
 * The overflow ("kebab") action trigger — a `DotsThreeVertical` button that
 * opens a small actions menu. Shared by the Explorer item table and the
 * Identity Manager session table (each in a `.mini-app-row-actions-cell` within
 * a `.mini-app-row-actions-column`).
 *
 * Pass the menu-opening `onClick` and a `title`; all other button attributes
 * (e.g. `aria-expanded` for a toggle, `aria-busy`) pass through. `aria-label` is
 * required — the only child is the aria-hidden icon, so the button has no other
 * accessible name.
 */
interface MiniAppRowActionsButtonProps
  extends Omit<ComponentProps<"button">, "aria-label"> {
  "aria-label": string;
}

export function MiniAppRowActionsButton({
  className,
  type = "button",
  ...props
}: MiniAppRowActionsButtonProps) {
  return (
    <button
      aria-haspopup="menu"
      {...props}
      className={classNames(
        "icon-button",
        "mini-app-row-actions-button",
        className,
      )}
      type={type}
    >
      <DotsThreeVerticalIcon aria-hidden="true" size={18} />
    </button>
  );
}
