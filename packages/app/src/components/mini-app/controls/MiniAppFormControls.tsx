import { type ComponentProps, createElement } from "react";
import { classNames } from "../../shared/classNames";
import "./MiniAppFormControls.css";

export function MiniAppInput({ className, ...props }: ComponentProps<"input">) {
  return (
    <input {...props} className={classNames("mini-app-input", className)} />
  );
}

export function MiniAppSelect({
  className,
  ...props
}: ComponentProps<"select">) {
  return (
    <select {...props} className={classNames("mini-app-select", className)} />
  );
}

export function MiniAppTextarea({
  className,
  ...props
}: ComponentProps<"textarea">) {
  return (
    <textarea
      {...props}
      className={classNames("mini-app-textarea", className)}
    />
  );
}

// A borderless text editor that fills its pane, such as a note body. It owns
// only the shared focus treatment; the host lays out and pads the surface.
export function MiniAppEditor({
  className,
  ...props
}: ComponentProps<"textarea">) {
  return (
    <textarea {...props} className={classNames("mini-app-editor", className)} />
  );
}

export function MiniAppField({ className, ...props }: ComponentProps<"label">) {
  return createElement("label", {
    ...props,
    className: classNames("mini-app-field", className),
  });
}

export function MiniAppFieldGroup({
  className,
  ...props
}: ComponentProps<"div">) {
  return <div {...props} className={classNames("mini-app-field", className)} />;
}
