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

function backfillStatus(phase: Thumbnails["backfill"]): string | null {
  if (phase.status !== "running") return null;
  if (phase.total === 0) return "Checking for attachments without thumbnails…";
  // A source added during the pass can carry `done` past the first count.
  const done = Math.min(phase.done, phase.total);
  return `Generating thumbnails: ${done} of ${phase.total}`;
}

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

/**
 * The device's thumbnail switch, cache-clear action, and live backfill
 * progress. Turning it off stops drawing; thumbnails already drawn stay shown
 * until cleared.
 */
export function ThumbnailSettingsPanel({
  thumbnails,
}: {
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (phase.status === "running" && clearState.status === "cleared") {
      setClearState({ status: "idle" });
    }
  }, [clearState.status, phase.status]);

  const handleClearCache = useCallback(async () => {
    if (clearState.status === "clearing") return;
    setClearState({ status: "clearing" });
    try {
      const count = await thumbnails.clear();
      if (!mountedRef.current) return;
      setClearState({ count, status: "cleared" });
    } catch {
      if (!mountedRef.current) return;
      setClearState({ status: "error" });
    }
  }, [clearState.status, thumbnails]);

  const status = backfillStatus(phase) ?? clearCacheStatus(clearState);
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
      {status && (
        <p className="app-settings-hint" role="status">
          {status}
        </p>
      )}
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
