import type { ComponentProps } from "react";
import { classNames } from "../../shared/classNames";
import "./MiniAppRange.css";

export function MiniAppRange({
  className,
  ...props
}: Omit<ComponentProps<"input">, "type">) {
  return (
    <input
      {...props}
      className={classNames("mini-app-range", className)}
      type="range"
    />
  );
}
