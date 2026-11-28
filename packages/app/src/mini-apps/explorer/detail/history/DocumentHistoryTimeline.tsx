import { CaretLeftIcon } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { PauseIcon } from "@phosphor-icons/react/dist/csr/Pause";
import { PlayIcon } from "@phosphor-icons/react/dist/csr/Play";
import { SkipBackIcon } from "@phosphor-icons/react/dist/csr/SkipBack";
import { SkipForwardIcon } from "@phosphor-icons/react/dist/csr/SkipForward";
import type { ReactNode } from "react";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import type { DocumentHistoryActivity } from "../../../../stores/document-history/documentHistoryActivity";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { DocumentHistoryHeatmapTrack } from "./DocumentHistoryHeatmapTrack";
import "./ExplorerDocumentHistory.css";

const ICON_SIZE = 18;

function TimelineButton(params: {
  children: ReactNode;
  disabled: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <MiniAppButton
      aria-label={params.label}
      className="mini-app-icon-button"
      disabled={params.disabled}
      onClick={params.onClick}
      title={params.label}
    >
      {params.children}
    </MiniAppButton>
  );
}

/**
 * The history transport: jump, step, play, and an integrated stacked-author
 * activity heatmap scrubber over every change, with the selected change's time
 * and what it changed.
 */
export function DocumentHistoryTimeline(params: {
  /** Controls for the version on screen, such as restoring it. */
  actions?: ReactNode;
  /** Stacked uploader contribution activity across the timeline. */
  activity: DocumentHistoryActivity;
  /** Names each uploader lane; without it only a key id is shown. */
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  /** Phrases describing the change on screen; null while it replays. */
  changeSummary: ReadonlyArray<string> | null;
  /** When the selected change was made, ready to read. */
  changeTime: string;
  /** What the reader should know about that time, such as a corrected clock. */
  changeTimeNote?: string | null;
  newerAvailable: boolean;
  onReload: () => void;
  onSeek: (index: number) => void;
  onStep: (delta: -1 | 1) => void;
  onTogglePlay: () => void;
  playing: boolean;
  /**
   * Where the server's signed history holds the selected change, once a
   * check has said.
   */
  provenance?: string | null;
  selectedIndex: number;
  stopCount: number;
  /** Whether the history was checked against the signed uploads. */
  verification?: ReactNode;
  /** Who uploaded the selected change, when that is known. */
  writer?: ReactNode;
}) {
  const last = params.stopCount - 1;
  const atFirst = params.selectedIndex <= 0;
  const atLast = params.selectedIndex >= last;
  const position = `${params.selectedIndex + 1} / ${params.stopCount}`;

  return (
    <section
      aria-label={EXPLORER_LABELS.documentHistorySubtitle}
      className="explorer-document-history-timeline"
    >
      <div className="explorer-document-history-transport">
        <TimelineButton
          disabled={atFirst}
          label={EXPLORER_LABELS.documentHistoryFirstAction}
          onClick={() => params.onSeek(0)}
        >
          <SkipBackIcon aria-hidden size={ICON_SIZE} />
        </TimelineButton>
        <TimelineButton
          disabled={atFirst}
          label={EXPLORER_LABELS.documentHistoryPreviousAction}
          onClick={() => params.onStep(-1)}
        >
          <CaretLeftIcon aria-hidden size={ICON_SIZE} />
        </TimelineButton>
        <TimelineButton
          disabled={last === 0}
          label={
            params.playing
              ? EXPLORER_LABELS.documentHistoryPauseAction
              : EXPLORER_LABELS.documentHistoryPlayAction
          }
          onClick={params.onTogglePlay}
        >
          {params.playing ? (
            <PauseIcon aria-hidden size={ICON_SIZE} />
          ) : (
            <PlayIcon aria-hidden size={ICON_SIZE} />
          )}
        </TimelineButton>
        <TimelineButton
          disabled={atLast}
          label={EXPLORER_LABELS.documentHistoryNextAction}
          onClick={() => params.onStep(1)}
        >
          <CaretRightIcon aria-hidden size={ICON_SIZE} />
        </TimelineButton>
        <TimelineButton
          disabled={atLast}
          label={EXPLORER_LABELS.documentHistoryLastAction}
          onClick={() => params.onSeek(last)}
        >
          <SkipForwardIcon aria-hidden size={ICON_SIZE} />
        </TimelineButton>
        <span className="explorer-document-history-position">{position}</span>
        <DocumentHistoryHeatmapTrack
          activity={params.activity}
          disabled={last === 0}
          onSeek={params.onSeek}
          position={position}
          resolveUserLabel={params.attributionUserLabelResolver}
          selectedIndex={params.selectedIndex}
          stopCount={params.stopCount}
        />
      </div>
      <p className="explorer-document-history-caption">
        <strong>{params.changeTime}</strong>
        {params.changeTimeNote ? <span>{params.changeTimeNote}</span> : null}
        {params.writer}
        {params.provenance ? <span>{params.provenance}</span> : null}
        {/* Keeps its line while a stop replays, so the document never jumps. */}
        <span>{params.changeSummary?.join(" · ") ?? " "}</span>
      </p>
      {params.verification}
      {params.actions}
      {params.newerAvailable ? (
        <div className="explorer-document-history-newer">
          <MiniAppStatus as="span">
            {EXPLORER_LABELS.documentHistoryNewerAvailable}
          </MiniAppStatus>
          <MiniAppButton onClick={params.onReload}>
            {EXPLORER_LABELS.documentHistoryReloadAction}
          </MiniAppButton>
        </div>
      ) : null}
    </section>
  );
}
