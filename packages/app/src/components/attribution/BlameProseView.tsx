import type { CSSProperties } from "react";
import { classNames } from "../shared/classNames";
import "./BlameProseView.css";

export interface BlameProseRange {
  readonly endIndex: number;
  readonly startIndex: number;
  readonly text: string;
  readonly writerKeyFingerprint: string | null;
  readonly writerUserId: string | null;
}

export interface BlameWriterIdentity {
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

// camelCase / snake_case / kebab-case field key -> Title Case words for display
// (firstName -> "First Name", card_number -> "Card Number").
export function humanizeBlameFieldKey(fieldKey: string): string {
  const words = fieldKey
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .split(/[\s_-]+/u)
    .filter((word) => word.length > 0);
  return words.length > 0
    ? words
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ")
    : fieldKey;
}

// Step hues by the golden angle in first-appearance order so the writers
// actually present on screen always land on well-separated colors.
const BLAME_GOLDEN_ANGLE = 137.508;

function blameHueForIndex(index: number): number {
  return Math.round((index * BLAME_GOLDEN_ANGLE) % 360);
}

function blameRunStyle(hue: number): CSSProperties {
  return {
    backgroundColor: `hsla(${hue}, 70%, 55%, 0.28)`,
    borderBottom: `2px solid hsla(${hue}, 70%, 50%, 0.85)`,
  };
}

function blameSwatchStyle(hue: number): CSSProperties {
  return {
    backgroundColor: `hsla(${hue}, 70%, 50%, 0.85)`,
  };
}

export interface BlameProseViewProps {
  readonly proseClassName?: string | undefined;
  readonly ranges: ReadonlyArray<BlameProseRange>;
  readonly renderWriterLabel: (writer: BlameWriterIdentity) => string;
  readonly renderWriterTitle: (writer: BlameWriterIdentity) => string;
  readonly unattributedLabel: string;
  readonly unattributedTitle: string;
}

/**
 * Renders tinted per-writer prose spans alongside a matching color-swatch
 * legend. Shared by Explorer Document Info Blame and the inline Note editor
 * blame toggle.
 */
export function BlameProseView({
  proseClassName,
  ranges,
  renderWriterLabel,
  renderWriterTitle,
  unattributedLabel,
  unattributedTitle,
}: BlameProseViewProps) {
  const legend: BlameWriterIdentity[] = [];
  const hues = new Map<string, number>();
  const seenWriters = new Set<string>();
  let hasUnattributed = false;

  for (const range of ranges) {
    if (!range.writerKeyFingerprint) {
      hasUnattributed = true;
      continue;
    }
    if (!hues.has(range.writerKeyFingerprint)) {
      hues.set(range.writerKeyFingerprint, blameHueForIndex(hues.size));
    }
    if (!range.writerUserId) {
      hasUnattributed = true;
      continue;
    }
    if (!seenWriters.has(range.writerKeyFingerprint)) {
      seenWriters.add(range.writerKeyFingerprint);
      legend.push({
        writerKeyFingerprint: range.writerKeyFingerprint,
        writerUserId: range.writerUserId,
      });
    }
  }

  return (
    <>
      <div className={classNames("blame-prose", proseClassName)}>
        {ranges.map((range) => {
          const title =
            range.writerUserId && range.writerKeyFingerprint
              ? renderWriterTitle({
                  writerKeyFingerprint: range.writerKeyFingerprint,
                  writerUserId: range.writerUserId,
                })
              : unattributedTitle;
          return (
            <span
              className={
                range.writerKeyFingerprint
                  ? "blame-run"
                  : "blame-run blame-run--unattributed"
              }
              key={`${range.startIndex}-${range.endIndex}`}
              style={
                range.writerKeyFingerprint
                  ? blameRunStyle(hues.get(range.writerKeyFingerprint) ?? 0)
                  : undefined
              }
              title={title}
            >
              {range.text}
            </span>
          );
        })}
      </div>
      <ul className="blame-legend">
        {legend.map((writer) => (
          <li
            className="blame-legend-item"
            key={`${writer.writerUserId}:${writer.writerKeyFingerprint}`}
            title={renderWriterTitle(writer)}
          >
            <span
              className="blame-swatch"
              style={blameSwatchStyle(
                hues.get(writer.writerKeyFingerprint) ?? 0,
              )}
            />
            {renderWriterLabel(writer)}
          </li>
        ))}
        {hasUnattributed ? (
          <li className="blame-legend-item" title={unattributedTitle}>
            <span className="blame-swatch blame-swatch--unattributed" />
            {unattributedLabel}
          </li>
        ) : null}
      </ul>
    </>
  );
}
