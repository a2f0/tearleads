import type { Thumbnails } from "@tearleads/client-sdk";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  MiniAppButton,
  MiniAppCheckbox,
} from "../../components/mini-app/MiniAppLayout";
import { useOptionalTearleads } from "../../providers/sdk/TearleadsProvider";
import { setThumbnailsEnabled } from "../../providers/sdk/thumbnails/thumbnailPreference";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";
import "./SettingsApp.css";
import "./ThumbnailSettings.css";
import {
  DEFAULT_THUMBNAIL_BACKFILL_STATUS_DELAYS,
  HIDDEN_THUMBNAIL_BACKFILL_STATUS,
  shownThumbnailBackfillMessage,
  type ThumbnailBackfillStatusDelays,
  transitionThumbnailBackfillStatus,
} from "./thumbnailBackfillStatusMachine";

/** The part of `tearleads.thumbnails` the setting reads and changes. */
export type ThumbnailSettingsSource = Pick<
  Thumbnails,
  "backfill" | "canClear" | "clear" | "enabled" | "setEnabled" | "subscribe"
>;

type ClearCacheState =
  | { readonly status: "idle" }
  | { readonly status: "clearing" }
  | { readonly status: "cleared"; readonly count: number }
  | { readonly status: "error" };

function clearCacheStatus(state: ClearCacheState): string | null {
  switch (state.status) {
    case "clearing":
      return "Clearing thumbnail cache…";
    case "cleared":
      return state.count > 0
        ? "Cleared cached thumbnails."
        : "Thumbnail cache is already empty.";
    case "error":
      return "Could not clear thumbnail cache.";
    case "idle":
      return null;
  }
}

function useHeldBackfillStatus(
  phase: Thumbnails["backfill"],
  delays: ThumbnailBackfillStatusDelays,
): {
  readonly message: string | null;
  readonly reset: () => void;
} {
  const [state, setState] = useState(HIDDEN_THUMBNAIL_BACKFILL_STATUS);
  const { enterMs, exitMs } = delays;

  useEffect(() => {
    setState((current) =>
      transitionThumbnailBackfillStatus(current, {
        phase,
        type: "phase-changed",
      }),
    );
  }, [phase]);

  useEffect(() => {
    if (state.status !== "entering" && state.status !== "leaving") return;
    const timer = setTimeout(
      () =>
        setState((current) =>
          transitionThumbnailBackfillStatus(current, {
            type: "delay-elapsed",
          }),
        ),
      state.status === "entering" ? enterMs : exitMs,
    );
    return () => clearTimeout(timer);
  }, [enterMs, exitMs, state.status]);

  const reset = useCallback(() => {
    setState((current) =>
      transitionThumbnailBackfillStatus(current, { type: "reset" }),
    );
  }, []);

  return { message: shownThumbnailBackfillMessage(state), reset };
}

/**
 * The device's thumbnail switch, cache-clear action, and live backfill
 * progress. Turning it off stops drawing; thumbnails already drawn stay shown
 * until cleared.
 */
export function ThumbnailSettingsPanel({
  statusDelays = DEFAULT_THUMBNAIL_BACKFILL_STATUS_DELAYS,
  thumbnails,
}: {
  readonly statusDelays?: ThumbnailBackfillStatusDelays | undefined;
  readonly thumbnails: ThumbnailSettingsSource;
}) {
  const switchId = useId();
  const hintId = useId();
  const mountedRef = useRef(true);
  const [clearState, setClearState] = useState<ClearCacheState>({
    status: "idle",
  });
  const enabled = useTearleadsExternalValue(
    thumbnails.subscribe,
    () => thumbnails.enabled,
  );
  const phase = useTearleadsExternalValue(
    thumbnails.subscribe,
    () => thumbnails.backfill,
  );
  const canClear = useTearleadsExternalValue(
    thumbnails.subscribe,
    () => thumbnails.canClear,
  );
  const setEnabled = useCallback(
    (next: boolean) => setThumbnailsEnabled(thumbnails, next),
    [thumbnails],
  );
  const backfill = useHeldBackfillStatus(phase, statusDelays);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (backfill.message !== null && clearState.status === "cleared") {
      setClearState({ status: "idle" });
    }
  }, [backfill.message, clearState.status]);

  const handleClearCache = useCallback(async () => {
    if (clearState.status === "clearing") return;
    setClearState({ status: "clearing" });
    backfill.reset();
    try {
      const count = await thumbnails.clear();
      if (!mountedRef.current) return;
      setClearState({ count, status: "cleared" });
    } catch {
      if (!mountedRef.current) return;
      setClearState({ status: "error" });
    }
  }, [backfill.reset, clearState.status, thumbnails]);

  const status =
    clearState.status === "clearing"
      ? clearCacheStatus(clearState)
      : (backfill.message ?? clearCacheStatus(clearState));
  const clearDisabled = clearState.status === "clearing" || !canClear;

  return (
    <fieldset className="app-settings-group">
      <legend>Thumbnails</legend>
      <label className="app-settings-toggle" htmlFor={switchId}>
        <MiniAppCheckbox
          aria-describedby={hintId}
          checked={enabled}
          id={switchId}
          onChange={(event) => setEnabled(event.currentTarget.checked)}
          role="switch"
        />
        Generate thumbnails
      </label>
      <p className="app-settings-hint" id={hintId}>
        Draws small previews of images and PDFs on this device as they are added
        or synced. Thumbnails are never synced.
      </p>
      <div className="thumbnail-settings-actions">
        <MiniAppButton
          disabled={clearDisabled}
          onClick={() => void handleClearCache()}
          type="button"
        >
          {clearState.status === "clearing"
            ? "Clearing…"
            : "Clear thumbnail cache"}
        </MiniAppButton>
      </div>
      <p className="app-settings-hint thumbnail-settings-status" role="status">
        {status ?? ""}
      </p>
    </fieldset>
  );
}

/** The thumbnail setting, shown once the client is running. */
export function ThumbnailSettings() {
  const tearleads = useOptionalTearleads();
  return tearleads ? (
    <ThumbnailSettingsPanel thumbnails={tearleads.thumbnails} />
  ) : null;
}
