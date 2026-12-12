import type { Thumbnails } from "@tearleads/client-sdk";
import { useCallback, useId } from "react";
import { MiniAppCheckbox } from "../../components/mini-app/MiniAppLayout";
import { useOptionalTearleads } from "../../providers/sdk/TearleadsProvider";
import { setThumbnailsEnabled } from "../../providers/sdk/thumbnails/thumbnailPreference";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";
import "./ThumbnailSettings.css";

/** The part of `tearleads.thumbnails` the setting reads and changes. */
export type ThumbnailSettingsSource = Pick<
  Thumbnails,
  "backfill" | "enabled" | "setEnabled" | "subscribe"
>;

function backfillStatus(phase: Thumbnails["backfill"]): string | null {
  if (phase.status !== "running") return null;
  if (phase.total === 0) return "Checking for attachments without thumbnails…";
  // A source added during the pass can carry `done` past the first count.
  const done = Math.min(phase.done, phase.total);
  return `Generating thumbnails: ${done} of ${phase.total}`;
}

/**
 * The device's thumbnail switch and, while a backfill runs, its progress.
 * Turning it off stops drawing; thumbnails already drawn are still shown.
 */
export function ThumbnailSettingsPanel({
  thumbnails,
}: {
  readonly thumbnails: ThumbnailSettingsSource;
}) {
  const switchId = useId();
  const hintId = useId();
  const enabled = useTearleadsExternalValue(
    thumbnails.subscribe,
    () => thumbnails.enabled,
  );
  const phase = useTearleadsExternalValue(
    thumbnails.subscribe,
    () => thumbnails.backfill,
  );
  const setEnabled = useCallback(
    (next: boolean) => setThumbnailsEnabled(thumbnails, next),
    [thumbnails],
  );
  const status = backfillStatus(phase);

  return (
    <fieldset className="app-settings-group">
      <legend>Thumbnails</legend>
      <label className="thumbnail-settings-toggle" htmlFor={switchId}>
        <MiniAppCheckbox
          aria-checked={enabled}
          aria-describedby={hintId}
          checked={enabled}
          id={switchId}
          onChange={(event) => setEnabled(event.currentTarget.checked)}
          role="switch"
        />
        Generate thumbnails
      </label>
      <p className="thumbnail-settings-hint" id={hintId}>
        Draws small previews of images and PDFs on this device as they are added
        or synced. Thumbnails are never synced.
      </p>
      {status && (
        <p className="thumbnail-settings-hint" role="status">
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
