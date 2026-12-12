import { useId, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppSection,
  MiniAppSectionHeading,
} from "../../../components/mini-app/MiniAppLayout";

/**
 * Seeds the states a server restore or tampering leaves on a device, so the
 * Security tab and recovery guidance can be inspected without a real disaster.
 * The incidents it records are indistinguishable from real ones and stay in
 * the ledger until the local database is purged, which the confirmation says.
 */
export function DisasterRecoverySeedSection({
  blockedReason,
  canRun,
  isRunning,
  onStart,
  requiresConfirmation,
}: {
  readonly blockedReason: string | null;
  readonly canRun: boolean;
  readonly isRunning: boolean;
  readonly onStart: () => void;
  readonly requiresConfirmation: boolean;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const confirmCheckboxId = useId();
  const allowed = !requiresConfirmation || confirmed;

  return (
    <MiniAppSection className="system-monitor-seed-section">
      <MiniAppSectionHeading>
        <h2>Disaster Recovery Fixtures</h2>
      </MiniAppSectionHeading>
      <p className="system-monitor-seed-description">
        Seeds a synced Disaster Recovery folder with a guide and three notes,
        then records the security incidents a server restore and database
        tampering leave on a device (rollback, equivocation, malformed data, and
        hash mismatch) so the Security tab can be inspected. Incidents stay
        until this device&apos;s local database is purged; seeding again raises
        their counts.
      </p>
      {requiresConfirmation ? (
        <label
          className="system-monitor-seed-option"
          htmlFor={confirmCheckboxId}
        >
          <MiniAppCheckbox
            checked={confirmed}
            disabled={isRunning}
            id={confirmCheckboxId}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
          />
          <span>
            I understand this records security incidents on this device that
            only purging its local database removes.
          </span>
        </label>
      ) : null}
      {blockedReason ? (
        <p className="system-monitor-seed-note">{blockedReason}</p>
      ) : null}
      <MiniAppActions>
        <MiniAppButton disabled={!canRun || !allowed} onClick={onStart}>
          Seed Disaster Recovery
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppSection>
  );
}
