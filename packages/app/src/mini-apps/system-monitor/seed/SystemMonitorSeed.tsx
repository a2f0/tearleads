import { useId, useState } from "react";
import { LegalTermsAgreementPanel } from "../../../components/identity/legal-terms/LegalTermsAgreementPanel";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppNoticeBanner,
  MiniAppProgressBar,
  MiniAppSection,
  MiniAppSectionHeading,
} from "../../../components/mini-app/MiniAppLayout";
import { useLegalTermsAgreement } from "../../../identity/onboarding/legalTermsAgreement";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useSeedRunner } from "../../../providers/seed/SeedRunnerProvider";
import {
  isSeedRunnerBusy,
  type SeedActionKind,
  type SeedRunnerState,
} from "../../../providers/seed/seedRunnerMachine";
import {
  SEED_ACCOUNTS_BLOCKED_REASONS,
  type SeedAccountsStatus,
} from "../../../providers/seed/useSeedAccounts";
import {
  peerPaneLabel,
  usePaneSideOptional,
} from "../../../shell/pane/dual-pane";
import { DisasterRecoverySeedSection } from "./DisasterRecoverySeedSection";

const ACTIVE_SEED_LABELS: Readonly<Record<SeedActionKind, string>> = {
  continuity: "Seeding Continuity dataset",
  "disaster-recovery": "Seeding Disaster Recovery fixtures",
  "sync-refusals": "Seeding Sync Refusals fixtures",
};

function ActiveSeedRunBanner({
  onCancel,
  state,
}: {
  readonly onCancel: () => void;
  readonly state: Extract<
    SeedRunnerState,
    { status: "running" | "cancelling" }
  >;
}) {
  const label = ACTIVE_SEED_LABELS[state.kind];
  const hasProgress =
    state.completed !== undefined &&
    state.total !== undefined &&
    state.total > 0;
  const percent = hasProgress
    ? Math.round(((state.completed ?? 0) / (state.total ?? 1)) * 100)
    : 0;
  const progressText = hasProgress
    ? `${state.step} (${state.completed}/${state.total})`
    : state.step;

  return (
    <div className="system-monitor-seed-status" role="status">
      <MiniAppNoticeBanner
        actions={
          <MiniAppButton
            disabled={state.status === "cancelling"}
            onClick={onCancel}
          >
            {state.status === "cancelling" ? "Cancelling..." : "Cancel"}
          </MiniAppButton>
        }
        description={progressText}
        title={label}
        tone="info"
      />
      <MiniAppProgressBar
        label={label}
        percent={percent}
        tone={
          state.status === "cancelling" || !hasProgress ? "muted" : "default"
        }
      />
    </div>
  );
}

function SeedRunStatusBanner({
  onCancel,
  onReset,
  state,
}: {
  readonly onCancel: () => void;
  readonly onReset: () => void;
  readonly state: SeedRunnerState;
}) {
  switch (state.status) {
    case "idle":
    case "settling":
      return null;
    case "running":
    case "cancelling":
      return <ActiveSeedRunBanner onCancel={onCancel} state={state} />;
    case "completed":
      return (
        <div className="system-monitor-seed-status">
          <MiniAppNoticeBanner
            description={state.details.join(" ")}
            onDismiss={onReset}
            title={state.summary}
            tone="info"
          />
        </div>
      );
    case "cancelled":
      return (
        <div className="system-monitor-seed-status">
          <MiniAppNoticeBanner
            description={state.summary}
            onDismiss={onReset}
            title="Seeding cancelled"
            tone="warning"
          />
        </div>
      );
    case "failed":
      return (
        <div className="system-monitor-seed-status">
          <MiniAppNoticeBanner
            description={state.error}
            onDismiss={onReset}
            title="Seeding failed"
            tone="error"
          />
        </div>
      );
  }
}

/** The accounts a seed derives from the owner's key, as this tab offers them. */
interface DerivedAccountsAvailability {
  readonly status: SeedAccountsStatus;
  /** Shows the legal terms the accounts register under, to agree to. */
  readonly onReviewLegalTerms: () => void;
}

/**
 * An opt-in that creates accounts on the server, so it starts unchecked and
 * says how many. Hidden where the host cannot sign them in.
 */
function DerivedAccountsOption({
  availability,
  checked,
  disabled,
  label,
  onChange,
}: {
  readonly availability: DerivedAccountsAvailability;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) {
  const checkboxId = useId();
  const { status } = availability;
  if (status === "unsupported") return null;
  const ready = status === "ready";
  return (
    <>
      <label className="system-monitor-seed-option" htmlFor={checkboxId}>
        <MiniAppCheckbox
          checked={checked && ready}
          disabled={disabled || !ready}
          id={checkboxId}
          onChange={(event) => onChange(event.currentTarget.checked)}
        />
        <span>{label}</span>
      </label>
      {status === "needs-legal-terms" ? (
        <>
          <p className="system-monitor-seed-note">
            {SEED_ACCOUNTS_BLOCKED_REASONS[status]}
          </p>
          <MiniAppActions>
            <MiniAppButton
              disabled={disabled}
              onClick={availability.onReviewLegalTerms}
              variant="ghost"
            >
              Review the Terms
            </MiniAppButton>
          </MiniAppActions>
        </>
      ) : null}
    </>
  );
}

function SyncRefusalsSeedSection({
  canRunLocalOnly,
  canRunRemote,
  derivedAccounts,
  isRunning,
  localBlockedReason,
  onStart,
  remoteBlockedReason,
  requiresConfirmation,
}: {
  readonly canRunLocalOnly: boolean;
  readonly canRunRemote: boolean;
  readonly derivedAccounts: DerivedAccountsAvailability;
  readonly isRunning: boolean;
  readonly localBlockedReason: string | null;
  readonly onStart: (
    includeRemote: boolean,
    includeCollaborator: boolean,
  ) => void;
  readonly remoteBlockedReason: string | null;
  readonly requiresConfirmation: boolean;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [withCollaborator, setWithCollaborator] = useState(false);
  const includeCollaborator =
    withCollaborator && derivedAccounts.status === "ready";
  const confirmCheckboxId = useId();
  const allowed = !requiresConfirmation || confirmed;

  return (
    <MiniAppSection className="system-monitor-seed-section">
      <MiniAppSectionHeading>
        <h2>Sync Refusals &amp; Recovery Fixtures</h2>
      </MiniAppSectionHeading>
      <p className="system-monitor-seed-description">
        Seeds live remote Trash and guide fixtures plus 16 inert local SQLite
        refusal and recovery fixtures (and a device-local sync notice) so
        Explorer, Outgoing, Recovery, Document Info, and Sync Status can be
        inspected directly in this pane.
      </p>
      <DerivedAccountsOption
        availability={derivedAccounts}
        checked={withCollaborator}
        disabled={isRunning}
        label="Also have a derived collaborator share a read-only folder with you (creates 1 account on this server; Seed Sync Refusals only)"
        onChange={setWithCollaborator}
      />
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
            I understand these developer fixtures modify this account&apos;s
            local database and synced workspace.
          </span>
        </label>
      ) : null}
      {remoteBlockedReason ? (
        <p className="system-monitor-seed-note">{remoteBlockedReason}</p>
      ) : null}
      {localBlockedReason && localBlockedReason !== remoteBlockedReason ? (
        <p className="system-monitor-seed-note">{localBlockedReason}</p>
      ) : null}
      <MiniAppActions>
        <MiniAppButton
          disabled={!canRunRemote || !allowed}
          onClick={() => onStart(true, includeCollaborator)}
        >
          Seed Sync Refusals
        </MiniAppButton>
        <MiniAppButton
          disabled={!canRunLocalOnly || !allowed}
          onClick={() => onStart(false, false)}
        >
          Seed Local Fixtures Only
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppSection>
  );
}

function ContinuitySeedSection({
  blockedReason,
  canRun,
  continuityAssetsAvailable,
  derivedAccounts,
  isRunning,
  onStart,
  peerLabel,
  peerSharingSupported,
  peerUserId,
  requiresConfirmation,
}: {
  readonly blockedReason: string | null;
  readonly canRun: boolean;
  readonly continuityAssetsAvailable: boolean;
  readonly derivedAccounts: DerivedAccountsAvailability;
  readonly isRunning: boolean;
  readonly onStart: (
    shareFoldersWithUserId: string | null,
    includeRoster: boolean,
  ) => void;
  readonly peerLabel: string;
  readonly peerSharingSupported: boolean;
  readonly peerUserId: string | null;
  readonly requiresConfirmation: boolean;
}) {
  const [shareWithPeer, setShareWithPeer] = useState(true);
  const [withRoster, setWithRoster] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const shareCheckboxId = useId();
  const confirmCheckboxId = useId();
  const waitingForPeerShare =
    peerSharingSupported && shareWithPeer && !peerUserId;
  const allowed = !requiresConfirmation || confirmed;

  return (
    <MiniAppSection className="system-monitor-seed-section">
      <MiniAppSectionHeading>
        <h2>Continuity Dataset</h2>
      </MiniAppSectionHeading>
      <p className="system-monitor-seed-description">
        Populates this pane with the pinned Continuity fixtures (8 contacts with
        avatars, 5 notes, 16 structured files with attachments, and the Family
        and Family Photos folders with a shared calendar). Runs are idempotent
        and safe to resume after cancelling.
      </p>
      {peerSharingSupported && continuityAssetsAvailable ? (
        <label className="system-monitor-seed-option" htmlFor={shareCheckboxId}>
          <MiniAppCheckbox
            checked={shareWithPeer}
            disabled={isRunning}
            id={shareCheckboxId}
            onChange={(event) => setShareWithPeer(event.currentTarget.checked)}
          />
          <span>
            Share Family folders with {peerLabel} (adds {peerLabel} to Members
            if needed)
            {!peerUserId ? ` — waiting for ${peerLabel} to sign in` : ""}
          </span>
        </label>
      ) : null}
      {continuityAssetsAvailable ? (
        <DerivedAccountsOption
          availability={derivedAccounts}
          checked={withRoster}
          disabled={isRunning}
          label="Also seed the Family roster: creates 4 derived member accounts on this server, adds them to the Family group, and has them make their edits to the shared folders"
          onChange={setWithRoster}
        />
      ) : null}
      {requiresConfirmation && continuityAssetsAvailable ? (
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
            I understand this seeds Continuity fixtures into this account.
          </span>
        </label>
      ) : null}
      {blockedReason ? (
        <p className="system-monitor-seed-note">{blockedReason}</p>
      ) : null}
      <MiniAppActions>
        <MiniAppButton
          disabled={!canRun || !allowed || waitingForPeerShare}
          onClick={() =>
            onStart(
              peerSharingSupported && shareWithPeer ? peerUserId : null,
              withRoster && derivedAccounts.status === "ready",
            )
          }
        >
          Seed Continuity Dataset
        </MiniAppButton>
      </MiniAppActions>
    </MiniAppSection>
  );
}

/**
 * The Seed tab. Its opt-ins and confirmations are choices made for the
 * signed-in identity, so another identity starts from none.
 */
export function SystemMonitorSeed() {
  const { signingFingerprint } = useIdentity();
  return <SeedTabForIdentity key={signingFingerprint ?? "no-identity"} />;
}

function SeedTabForIdentity() {
  const hostConfig = useAppHostConfig();
  const side = usePaneSideOptional();
  const peerLabel = side ? peerPaneLabel(side) : "Peer";
  const requiresConfirmation = !hostConfig.profile.features.manualSeeding;
  const {
    canRunContinuity,
    canRunDisasterRecovery,
    canRunSyncRefusalsLocalOnly,
    canRunSyncRefusalsRemote,
    cancel,
    continuityAssetsAvailable,
    continuityBlockedReason,
    derivedAccounts: derivedAccountsStatus,
    disasterRecoveryBlockedReason,
    peerSharingSupported,
    reset,
    startContinuitySeed,
    startDisasterRecoverySeed,
    startSyncRefusalsSeed,
    state,
    syncRefusalsLocalBlockedReason,
    syncRefusalsRemoteBlockedReason,
    verifiedPeerUserId: peerUserId,
  } = useSeedRunner();

  const { agree } = useLegalTermsAgreement();
  // Derived accounts register under the page's agreement; a page that has
  // none, such as one that recovered an existing account, agrees here.
  const [reviewingLegalTerms, setReviewingLegalTerms] = useState(false);

  const isRunning = isSeedRunnerBusy(state);
  const derivedAccounts: DerivedAccountsAvailability = {
    onReviewLegalTerms: () => setReviewingLegalTerms(true),
    status: derivedAccountsStatus,
  };

  if (reviewingLegalTerms && derivedAccountsStatus === "needs-legal-terms") {
    return (
      <LegalTermsAgreementPanel
        onAgree={() => {
          agree();
          setReviewingLegalTerms(false);
        }}
        onBack={() => setReviewingLegalTerms(false)}
      />
    );
  }

  return (
    <div className="system-monitor-seed">
      <SeedRunStatusBanner onCancel={cancel} onReset={reset} state={state} />

      <ContinuitySeedSection
        blockedReason={continuityBlockedReason}
        canRun={canRunContinuity}
        continuityAssetsAvailable={continuityAssetsAvailable}
        derivedAccounts={derivedAccounts}
        isRunning={isRunning}
        onStart={(shareFoldersWithUserId, includeRoster) =>
          startContinuitySeed({
            includeRoster,
            peerLabel,
            shareFoldersWithUserId,
          })
        }
        peerLabel={peerLabel}
        peerSharingSupported={peerSharingSupported}
        peerUserId={peerUserId}
        requiresConfirmation={requiresConfirmation}
      />

      <SyncRefusalsSeedSection
        canRunLocalOnly={canRunSyncRefusalsLocalOnly}
        canRunRemote={canRunSyncRefusalsRemote}
        derivedAccounts={derivedAccounts}
        isRunning={isRunning}
        localBlockedReason={syncRefusalsLocalBlockedReason}
        onStart={(includeRemote, includeCollaborator) =>
          startSyncRefusalsSeed({ includeCollaborator, includeRemote })
        }
        remoteBlockedReason={syncRefusalsRemoteBlockedReason}
        requiresConfirmation={requiresConfirmation}
      />

      <DisasterRecoverySeedSection
        blockedReason={disasterRecoveryBlockedReason}
        canRun={canRunDisasterRecovery}
        isRunning={isRunning}
        onStart={startDisasterRecoverySeed}
        requiresConfirmation={requiresConfirmation}
      />
    </div>
  );
}
