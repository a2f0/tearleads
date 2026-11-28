import { type CSSProperties, type PointerEvent, useState } from "react";
import { MiniAppRange } from "../../../../components/mini-app/MiniAppLayout";
import type {
  DocumentHistoryActivity,
  DocumentHistoryActivityLane,
  DocumentHistoryActivityRun,
} from "../../../../stores/document-history/documentHistoryActivity";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  getExplorerAttributionWriterLabel,
  getExplorerAttributionWriterTitle,
} from "../attributionDisplay";
import "./ExplorerDocumentHistory.css";

/** Half of `MiniAppRange`'s `1rem` thumb width, in CSS pixels. */
const THUMB_HALF_WIDTH_PX = 8;

/** Maximum ink mix (%) for direct-attributed heat bars; leaves 100% ink for the playhead. */
const DIRECT_MAX_INK_PERCENT = 78;
const UNATTRIBUTED_MAX_INK_PERCENT = 54;

function mixInkColor(intensity: number, maxInkPercent: number): string {
  const percent = Math.round(intensity * maxInkPercent);
  return `color-mix(in oklab, var(--color-dark) ${percent}%, var(--color-light))`;
}

function runStyle(
  run: DocumentHistoryActivityRun,
  binCount: number,
  maxInkPercent: number,
): CSSProperties {
  const span = run.endBin - run.startBin + 1;
  const left = `${(run.startBin / binCount) * 100}%`;
  const width = `${(span / binCount) * 100}%`;

  if (run.intensities.length <= 1) {
    const intensity = run.intensities[0] ?? 1;
    return {
      background: mixInkColor(intensity, maxInkPercent),
      left,
      width,
    };
  }

  const count = run.intensities.length;
  const stops = run.intensities.map((intensity, index) => {
    const stopPercent = (((index + 0.5) / count) * 100).toFixed(2);
    return `${mixInkColor(intensity, maxInkPercent)} ${stopPercent}%`;
  });
  return {
    background: `linear-gradient(to right, ${stops.join(", ")})`,
    left,
    width,
  };
}

function laneLabel(
  lane: DocumentHistoryActivityLane,
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined,
): { readonly text: string; readonly title: string | undefined } {
  switch (lane.kind) {
    case "writer": {
      if (lane.writer === null) {
        return {
          text: EXPLORER_LABELS.documentHistoryUnattributedLane,
          title: EXPLORER_LABELS.documentHistoryUnattributedLaneTitle,
        };
      }
      const text =
        getExplorerAttributionWriterLabel(lane.writer, resolveUserLabel) ||
        EXPLORER_LABELS.documentHistoryUnattributedLane;
      return {
        text,
        title: getExplorerAttributionWriterTitle(lane.writer, resolveUserLabel),
      };
    }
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
      const exhaustive: never = lane.kind;
      return exhaustive;
    }
  }
}

function cssCustomProperty(name: string, value: string): CSSProperties {
  return { [name]: value } as CSSProperties;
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
          className={
            index === params.activeLaneIndex
              ? "explorer-document-history-heatmap-label explorer-document-history-heatmap-label--active"
              : lane.kind === "unattributed"
                ? "explorer-document-history-heatmap-label explorer-document-history-heatmap-label--unattributed"
                : "explorer-document-history-heatmap-label"
          }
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
  const usableWidth = rect.width - THUMB_HALF_WIDTH_PX * 2;
  if (usableWidth <= 0) {
    return null;
  }
  const raw = (event.clientX - rect.left - THUMB_HALF_WIDTH_PX) / usableWidth;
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

  return (
    <div
      className="explorer-document-history-heatmap"
      data-disabled={disabled ? "true" : undefined}
    >
      <HeatmapLabels activeLaneIndex={activeLaneIndex} lanes={resolvedLanes} />
      <div
        className="explorer-document-history-heatmap-scrubber"
        style={cssCustomProperty("--history-progress", String(progress))}
      >
        <HeatmapLanes activeLaneIndex={activeLaneIndex} activity={activity} />
        {hoverProgress !== null ? (
          <span
            aria-hidden="true"
            className="explorer-document-history-heatmap-hover"
            style={cssCustomProperty("--history-hover", String(hoverProgress))}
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
