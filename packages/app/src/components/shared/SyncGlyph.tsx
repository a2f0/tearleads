import { WarningIcon, WifiSlashIcon } from "../icons/themedIcons";
import { classNames } from "./classNames";
import "./SyncGlyph.css";

/**
 * The tones the shared sync glyph paints. Deliberately the same set as the
 * footer indicator's `SyncStatus`, so that model maps across without a lookup
 * table; the Explorer's per-object states fold into it (see the badge).
 */
export type SyncGlyphTone =
  | "inactive"
  | "loading"
  | "synced"
  | "syncing"
  | "pending"
  | "offline"
  | "reconnecting"
  | "blocked"
  | "error"
  | "billing";

/**
 * One sync vocabulary for the whole app: a coloured dot for passive states
 * (green synced, a pulsing green ring while syncing, calm blue for queued
 * local edits, a pulsing muted ring while reconnecting, muted dot while
 * checking, muted ring when nothing can sync yet), a muted offline icon when
 * disconnected, and a warning glyph for states that need the user to act.
 * Shared by the footer-tray indicator and Explorer's per-object badge so both
 * read identically.
 */
export function SyncGlyph({
  className,
  tone,
}: {
  className?: string | undefined;
  tone: SyncGlyphTone;
}) {
  const glyphClassName = classNames(
    "sync-glyph",
    `sync-glyph--${tone}`,
    className,
  );

  if (tone === "billing" || tone === "blocked" || tone === "error") {
    return (
      <WarningIcon
        aria-hidden
        className={glyphClassName}
        focusable={false}
        size={18}
        weight="fill"
      />
    );
  }

  if (tone === "offline") {
    return (
      <WifiSlashIcon
        aria-hidden
        className={glyphClassName}
        focusable={false}
        size={18}
      />
    );
  }

  return (
    <span
      aria-hidden
      className={classNames(glyphClassName, "sync-glyph--dot")}
    />
  );
}
