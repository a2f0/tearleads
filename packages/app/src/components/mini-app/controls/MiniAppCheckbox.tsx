import type { ComponentProps } from "react";
import { classNames } from "../../shared/classNames";
import "./MiniAppCheckbox.css";

export function MiniAppCheckbox({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type">) {
  return (
    <input
      {...props}
      className={classNames("mini-app-checkbox", className)}
      type="checkbox"
    />
  );
}
