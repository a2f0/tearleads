import { useCurrentWindow } from "@tearleads/windowing";
import {
  type ButtonHTMLAttributes,
  type ComponentProps,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { CheckIcon, ClipboardIcon } from "../../icons/themedIcons";
import { classNames } from "../../shared/classNames";
import "./MiniAppButton.css";
import type { DiagnosticAction } from "../../../host/AppDiagnostics";
import { useDiagnosticBreadcrumb } from "../../../providers/logging/useDiagnosticBreadcrumb";

/** "danger" marks a destructive action, such as destroying a key pair. */
type MiniAppButtonVariant = "default" | "danger" | "ghost";

type MiniAppButtonProps = ComponentProps<"button"> & {
  block?: boolean | undefined;
  loading?: boolean | undefined;
  variant?: MiniAppButtonVariant | undefined;
  diagnosticAction?: DiagnosticAction | undefined;
  /** Lays the children out as a centered icon + label row with a small gap. */
  withIcon?: boolean | undefined;
};

export function MiniAppButton({
  block = false,
  loading = false,
  children,
  className,
  type = "button",
  variant = "default",
  withIcon = false,
  diagnosticAction,
  ...props
}: MiniAppButtonProps) {
  const breadcrumb = useDiagnosticBreadcrumb();
  return (
    <button
      {...props}
      aria-busy={loading || props["aria-busy"]}
      disabled={loading || props.disabled}
      onClick={(event) => {
        if (diagnosticAction) breadcrumb(diagnosticAction);
        props.onClick?.(event);
      }}
      className={classNames(
        "mini-app-button",
        block && "mini-app-button--block",
        (withIcon || loading) && "mini-app-button--with-icon",
        variant !== "default" && `mini-app-button--${variant}`,
        className,
      )}
      type={type}
    >
      {loading && (
        <span className="mini-app-button-spinner" aria-hidden="true" />
      )}
      {children}
    </button>
  );
}

export const CLIPBOARD_COPIED_TITLE = "Copied to clipboard";
const CLIPBOARD_COPIED_STATUS_TEXT = "Successfully copied to clipboard";
const CLIPBOARD_COPY_FAILED_STATUS_TEXT = "Unable to copy to clipboard";
const CLIPBOARD_COPIED_STATE_DURATION_MS = 1200;

/**
 * Copies text and reports it the standard in-app way: the current window's
 * status bar shows "Successfully copied to clipboard" and `copied` stays true
 * briefly so the control can swap its glyph. A denied write, or a missing
 * Clipboard API (insecure contexts), reports "Unable to copy to clipboard"
 * the same way, unless `reportsFailure` is off. Call `copy` inside the click
 * handler so the write stays within the user gesture.
 */
export function useClipboardCopy({
  reportsFailure = true,
}: {
  reportsFailure?: boolean;
} = {}): {
  copied: boolean;
  copy: (value: string) => void;
} {
  const currentWindow = useCurrentWindow();
  const [copied, setCopied] = useState(false);
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimeoutRef.current) {
        clearTimeout(copiedTimeoutRef.current);
      }
    };
  }, []);

  const copy = useCallback(
    (value: string) => {
      const markCopied = () => {
        if (!mountedRef.current) {
          return;
        }
        if (copiedTimeoutRef.current) {
          clearTimeout(copiedTimeoutRef.current);
        }
        setCopied(true);
        currentWindow?.showStatusMessage(CLIPBOARD_COPIED_STATUS_TEXT);
        copiedTimeoutRef.current = setTimeout(() => {
          if (!mountedRef.current) {
            return;
          }
          setCopied(false);
          copiedTimeoutRef.current = null;
        }, CLIPBOARD_COPIED_STATE_DURATION_MS);
      };
      const reportFailure = () => {
        if (reportsFailure && mountedRef.current) {
          currentWindow?.showStatusMessage(CLIPBOARD_COPY_FAILED_STATUS_TEXT);
        }
      };

      if (!navigator.clipboard) {
        reportFailure();
        return;
      }
      void navigator.clipboard
        .writeText(value)
        .then(markCopied)
        .catch(reportFailure);
    },
    [currentWindow, reportsFailure],
  );

  return { copied, copy };
}

export function MiniAppClipboardButton({
  className,
  disabled,
  label,
  onClick,
  title,
  value,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "value"> & {
  label: string;
  /**
   * A function is resolved on click rather than on render, for values that are
   * expensive to build or that must be captured at the moment of the copy. Such
   * a value is always considered copyable, since emptiness cannot be checked
   * without doing the work the laziness exists to avoid.
   */
  value: string | null | undefined | (() => string);
  /**
   * Carried through to the underlying button, so a copy button can match the
   * controls it sits beside — `ghost` where the row already trades button chrome
   * for bare glyphs (the credit card's reveal toggles). Defaults, like the
   * button itself, to the framed `default`.
   */
  variant?: MiniAppButtonVariant | undefined;
}) {
  const resolveValue = typeof value === "function" ? value : null;
  const staticValue = typeof value === "function" ? "" : (value ?? "");
  const canCopy = resolveValue !== null || staticValue.trim().length > 0;
  const { copied, copy } = useClipboardCopy();

  return (
    <MiniAppButton
      {...props}
      aria-label={label}
      className={classNames(
        "icon-button",
        copied && "mini-app-clipboard-button--copied",
        className,
      )}
      disabled={disabled || !canCopy}
      onMouseDown={(event) => {
        props.onMouseDown?.(event);
        if (!event.defaultPrevented) {
          event.preventDefault();
        }
      }}
      onClick={(event) => {
        onClick?.(event);
        // navigator.clipboard is genuinely absent in insecure contexts.
        if (event.defaultPrevented || !canCopy || !navigator.clipboard) {
          return;
        }

        const resolved = resolveValue ? resolveValue() : staticValue;
        if (resolved.trim().length === 0) {
          return;
        }

        copy(resolved);
      }}
      title={copied ? CLIPBOARD_COPIED_TITLE : (title ?? label)}
    >
      {copied ? (
        <CheckIcon aria-hidden size={18} />
      ) : (
        <ClipboardIcon aria-hidden size={18} />
      )}
    </MiniAppButton>
  );
}
