import { type CSSProperties, type PointerEvent, useState } from "react";
import { MiniAppRange } from "../../../../components/mini-app/MiniAppLayout";
import { classNames } from "../../../../components/shared/classNames";
import type {
  DocumentHistoryActivity,
  DocumentHistoryActivityLane,
  DocumentHistoryActivityRun,
  DocumentHistoryActivityWriterLane,
} from "../../../../stores/document-history/documentHistoryActivity";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import "./ExplorerDocumentHistory.css";

/** Fallback half-width (in px) for `MiniAppRange`'s `1rem` thumb when computed root font size is unavailable. */
const DEFAULT_THUMB_HALF_WIDTH_PX = 8;

/** Maximum ink mix (%) for direct-attributed heat bars; leaves 100% ink for the playhead. */
const DIRECT_MAX_INK_PERCENT = 78;
const UNATTRIBUTED_MAX_INK_PERCENT = 54;

function thumbHalfWidthPx(element: HTMLElement): number {
  const root = element.ownerDocument.documentElement;
  const fontSize = Number.parseFloat(getComputedStyle(root).fontSize);
  return Number.isFinite(fontSize) && fontSize > 0
    ? fontSize * 0.5
    : DEFAULT_THUMB_HALF_WIDTH_PX;
}

interface HeatmapStyle extends CSSProperties {
  "--history-hover"?: string;
  "--history-progress"?: string;
  "--history-run-fill"?: string;
}

function mixInkColor(intensity: number, maxInkPercent: number): string {
  const percent = Math.round(intensity * maxInkPercent);
  return `color-mix(in oklab, var(--color-dark) ${percent}%, var(--color-light))`;
}

function runStyle(
  run: DocumentHistoryActivityRun,
  binCount: number,
  maxInkPercent: number,
): HeatmapStyle {
  const span = run.endBin - run.startBin + 1;
  const left = `${(run.startBin / binCount) * 100}%`;
  const width = `${(span / binCount) * 100}%`;

  const fill =
    run.intensities.length <= 1
      ? mixInkColor(run.intensities[0] ?? 1, maxInkPercent)
      : `linear-gradient(to right, ${run.intensities
          .map((intensity, index) => {
            const stopPercent = (
              ((index + 0.5) / run.intensities.length) *
              100
            ).toFixed(2);
            return `${mixInkColor(intensity, maxInkPercent)} ${stopPercent}%`;
          })
          .join(", ")})`;

  return {
    "--history-run-fill": fill,
    left,
    width,
  };
}

function writerLaneLabel(
  lane: DocumentHistoryActivityWriterLane,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): { readonly text: string; readonly title: string | undefined } {
  const [firstFingerprint] = lane.writerKeyFingerprints;
  const userLabel = resolveUserLabel?.(lane.writerUserId)?.trim() ?? "";
  const extraKeys = lane.writerKeyFingerprints.length - 1;
  const fallbackLabel =
    userLabel.length > 0
      ? userLabel
      : getExplorerAttributionWriterLabel({
          writerKeyFingerprint: firstFingerprint,
          writerUserId: lane.writerUserId,
        });

  if (lane.writerKeyFingerprints.length <= 1) {
    const title = getExplorerAttributionWriterTitle(
      {
        writerKeyFingerprint: firstFingerprint,
        writerUserId: lane.writerUserId,
      },
      userLabel.length > 0 ? () => userLabel : undefined,
    );
    return {
      text: fallbackLabel || EXPLORER_LABELS.documentHistoryUnattributedLane,
      title,
    };
  }

  const text =
    userLabel.length > 0
      ? userLabel
      : fallbackLabel.length > 0
        ? `${fallbackLabel} (+${extraKeys})`
        : EXPLORER_LABELS.documentHistoryUnattributedLane;
  const fingerprints = lane.writerKeyFingerprints.join(", ");
  const title =
    userLabel.length > 0
      ? `${userLabel} · ${lane.writerUserId} · ${fingerprints}`
      : `${lane.writerUserId} · ${fingerprints}`;
  return { text, title };
}

function laneLabel(
  lane: DocumentHistoryActivityLane,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): { readonly text: string; readonly title: string | undefined } {
  switch (lane.kind) {
    case "writer":
      return writerLaneLabel(lane, resolveUserLabel);
    case "others":
      return {
        text: EXPLORER_LABELS.documentHistoryOtherUploaders(
          lane.otherWriterCount,
        ),
        title: undefined,
      };
    case "unattributed":
      return {
        text: EXPLORER_LABELS.documentHistoryUnattributedLane,
        title: EXPLORER_LABELS.documentHistoryUnattributedLaneTitle,
      };
    case "activity":
      return {
        text: EXPLORER_LABELS.documentHistoryActivityLane,
        title: undefined,
      };
    default: {
      const exhaustive: never = lane;
      return exhaustive;
    }
  }
}

interface ResolvedHeatmapLane {
  readonly lane: DocumentHistoryActivityLane;
  readonly text: string;
  readonly title: string | undefined;
}

function HeatmapLabels(params: {
  activeLaneIndex: number;
  lanes: readonly ResolvedHeatmapLane[];
}) {
  return (
    <div className="explorer-document-history-heatmap-labels">
      {params.lanes.map(({ lane, text, title }, index) => (
        <span
          className={classNames(
            "explorer-document-history-heatmap-label",
            index === params.activeLaneIndex &&
              "explorer-document-history-heatmap-label--active",
            lane.kind === "unattributed" &&
              "explorer-document-history-heatmap-label--unattributed",
          )}
          data-lane-kind={lane.kind}
          key={lane.id}
          title={title}
        >
          {text}
        </span>
      ))}
    </div>
  );
}

function HeatmapLanes(params: {
  activeLaneIndex: number;
  activity: DocumentHistoryActivity;
}) {
  const { activeLaneIndex, activity } = params;
  return (
    <div aria-hidden="true" className="explorer-document-history-heatmap-lanes">
      {activity.lanes.map((lane, index) => {
        const maxInkPercent =
          lane.kind === "unattributed"
            ? UNATTRIBUTED_MAX_INK_PERCENT
            : DIRECT_MAX_INK_PERCENT;
        return (
          <div
            className={
              index === activeLaneIndex
                ? "explorer-document-history-heatmap-lane explorer-document-history-heatmap-lane--active"
                : "explorer-document-history-heatmap-lane"
            }
            data-lane-kind={lane.kind}
            key={lane.id}
          >
            {lane.runs.map((run) => (
              <span
                className={
                  lane.kind === "unattributed"
                    ? "explorer-document-history-heatmap-run explorer-document-history-heatmap-run--unattributed"
                    : "explorer-document-history-heatmap-run"
                }
                key={`${run.startBin}-${run.endBin}`}
                style={runStyle(run, activity.binCount, maxInkPercent)}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

function snappedHoverProgress(
  event: PointerEvent<HTMLInputElement>,
  last: number,
): number | null {
  if (event.pointerType !== "mouse" || last === 0) {
    return null;
  }
  const rect = event.currentTarget.getBoundingClientRect();
  const inset = thumbHalfWidthPx(event.currentTarget);
  const usableWidth = rect.width - inset * 2;
  if (usableWidth <= 0) {
    return null;
  }
  const raw = (event.clientX - rect.left - inset) / usableWidth;
  const clamped = Math.min(1, Math.max(0, raw));
  return Math.round(clamped * last) / last;
}

/**
 * Stacked author activity heatmap integrated directly with the accessible
 * `History position` range input. Dragging, tapping, or using arrow keys moves
 * the vertical playhead across all author lanes.
 */
export function DocumentHistoryHeatmapTrack(params: {
  activity: DocumentHistoryActivity;
  disabled: boolean;
  onSeek: (index: number) => void;
  position: string;
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined;
  selectedIndex: number;
  stopCount: number;
}) {
  const {
    activity,
    disabled,
    onSeek,
    position,
    resolveUserLabel,
    selectedIndex,
    stopCount,
  } = params;
  const [hoverProgress, setHoverProgress] = useState<number | null>(null);

  const last = Math.max(0, stopCount - 1);
  const progress = last === 0 ? 1 : selectedIndex / last;
  const activeLaneIndex = activity.laneIndexByStop[selectedIndex] ?? -1;
  const resolvedLanes: ResolvedHeatmapLane[] = activity.lanes.map((lane) => ({
    ...laneLabel(lane, resolveUserLabel),
    lane,
  }));
  const activeLane = resolvedLanes[activeLaneIndex];
  const valueText =
    activeLane !== undefined && activeLane.lane.kind !== "activity"
      ? `${position}, ${activeLane.text}`
      : position;

  const scrubberStyle: HeatmapStyle = {
    "--history-progress": String(progress),
  };
  const hoverStyle: HeatmapStyle | undefined =
    !disabled && hoverProgress !== null
      ? { "--history-hover": String(hoverProgress) }
      : undefined;

  return (
    <div
      className="explorer-document-history-heatmap"
      data-disabled={disabled ? "true" : undefined}
    >
      <HeatmapLabels activeLaneIndex={activeLaneIndex} lanes={resolvedLanes} />
      <div
        className="explorer-document-history-heatmap-scrubber"
        style={scrubberStyle}
      >
        <HeatmapLanes activeLaneIndex={activeLaneIndex} activity={activity} />
        {hoverStyle !== undefined ? (
          <span
            aria-hidden="true"
            className="explorer-document-history-heatmap-hover"
            style={hoverStyle}
          />
        ) : null}
        <span
          aria-hidden="true"
          className="explorer-document-history-heatmap-playhead"
        />
        <MiniAppRange
          aria-label={EXPLORER_LABELS.documentHistoryPositionLabel}
          aria-valuetext={valueText}
          className="explorer-document-history-slider explorer-document-history-heatmap-input"
          disabled={disabled}
          max={last}
          min={0}
          onBlur={() => setHoverProgress(null)}
          onChange={(event) => onSeek(Number(event.target.value))}
          onPointerCancel={() => setHoverProgress(null)}
          onPointerLeave={() => setHoverProgress(null)}
          onPointerMove={(event) => {
            if (!disabled) {
              setHoverProgress(snappedHoverProgress(event, last));
            }
          }}
          step={1}
          value={selectedIndex}
        />
      </div>
    </div>
  );
}
