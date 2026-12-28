import type { ReactNode } from "react";
import {
  InfoIcon,
  WarningCircleIcon,
  WarningIcon,
  XIcon,
} from "../../icons/themedIcons";
import { classNames } from "../../shared/classNames";
import "./MiniAppNoticeBanner.css";

export type MiniAppNoticeBannerTone = "info" | "warning" | "error";

function BannerIcon({ tone }: { tone: MiniAppNoticeBannerTone }) {
  const Icon =
    tone === "error"
      ? WarningCircleIcon
      : tone === "warning"
        ? WarningIcon
        : InfoIcon;
  return (
    <Icon
      aria-hidden="true"
      className="mini-app-notice-banner-icon"
      focusable="false"
      size={18}
      weight={tone === "info" ? "regular" : "fill"}
    />
  );
}

/**
 * Reusable inline banner for contextual status, sync refusals, and recovery
 * actions inside a mini-app panel.
 */
export function MiniAppNoticeBanner({
  actions,
  className,
  description,
  dismissLabel = "Dismiss",
  onDismiss,
  role,
  title,
  tone = "info",
}: {
  actions?: ReactNode | undefined;
  className?: string | undefined;
  description?: string | undefined;
  dismissLabel?: string | undefined;
  onDismiss?: (() => void) | undefined;
  role?: "alert" | "status" | undefined;
  title: string;
  tone?: MiniAppNoticeBannerTone | undefined;
}) {
  const effectiveRole = role ?? (tone === "error" ? "alert" : "status");

  return (
    <div
      className={classNames(
        "mini-app-notice-banner",
        `mini-app-notice-banner--${tone}`,
        className,
      )}
      data-notice-tone={tone}
      role={effectiveRole}
    >
      <div className="mini-app-notice-banner-main">
        <BannerIcon tone={tone} />
        <div className="mini-app-notice-banner-copy">
          <strong className="mini-app-notice-banner-title">{title}</strong>
          {description ? (
            <span className="mini-app-notice-banner-description">
              {description}
            </span>
          ) : null}
        </div>
      </div>
      {actions || onDismiss ? (
        <div className="mini-app-notice-banner-controls">
          {actions}
          {onDismiss ? (
            <button
              aria-label={dismissLabel}
              className="icon-button mini-app-notice-banner-dismiss"
              onClick={onDismiss}
              title={dismissLabel}
              type="button"
            >
              <XIcon aria-hidden="true" focusable="false" size={18} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
