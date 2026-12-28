import { useId, useLayoutEffect, useRef, useState } from "react";
import { RecoveryKeyBackupControls } from "../../../components/identity/recovery-key/RecoveryKeyBackupControls";
import { IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS } from "../../../components/identity/recovery-key/recoveryKeyDisclosure";
import {
  type RecoveryKeyFeedback,
  useRecoveryKeyDisclosure,
} from "../../../components/identity/recovery-key/useRecoveryKeyDisclosure";
import { TwoFactorSignInForm } from "../../../components/identity/TwoFactorSignInForm";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useRecoveryKeyRestore } from "../actions/useRecoveryKeyRestore";
import { RecoveryKeyRestoreForm } from "../recovery/RecoveryKeyRestoreForm";
import type { RecoveryKeyTab } from "../routes";

const RECOVERY_KEY_TABS: ReadonlyArray<MiniAppTabDescriptor<RecoveryKeyTab>> = [
  { id: "backup", label: "Backup" },
  { id: "recovery", label: "Recovery" },
];

/**
 * Runs as the shown tab changes, however it does: the tab list, Back, or a
 * link. Before paint, so that the next tab never shows what the last one left.
 */
function useTabChange(
  tab: RecoveryKeyTab,
  onChange: (tab: RecoveryKeyTab) => void,
) {
  const shownTabRef = useRef(tab);
  useLayoutEffect(() => {
    if (shownTabRef.current !== tab) {
      shownTabRef.current = tab;
      onChange(tab);
    }
  });
}

export function IdentityManagerRecoveryKeySection({
  activeTab,
  locked = false,
  selectTab,
}: {
  readonly activeTab: RecoveryKeyTab;
  readonly locked?: boolean;
  readonly selectTab: (tab: RecoveryKeyTab) => void;
}) {
  const { seedPhrase, signingFingerprint, signingKeyPair } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const idPrefix = useId();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const feedback: RecoveryKeyFeedback = { setError, setStatus };
  const disclosure = useRecoveryKeyDisclosure(
    feedback,
    activeTab === "backup",
    IDENTITY_MANAGER_RECOVERY_KEY_OPTIONS,
  );
  const restore = useRecoveryKeyRestore(feedback);
  useTabChange(activeTab, (tab) => {
    disclosure.hide();
    disclosure.cancelDisclosure();
    setError(null);
    if (tab === "recovery") {
      setStatus(null);
    } else {
      restore.setRestorePassphrase("");
      restore.clearPendingTwoFactor();
    }
  });

  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Recovery Key</h2>
      </MiniAppSectionHeading>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {status && <MiniAppStatus>{status}</MiniAppStatus>}
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={idPrefix}
        label="Recovery key sections"
        onSelect={selectTab}
        tabs={RECOVERY_KEY_TABS}
      />
      <MiniAppTabPanel activeTab={activeTab} idPrefix={idPrefix}>
        {activeTab === "backup" ? (
          signingKeyPair === null && signingFingerprint !== null ? (
            <MiniAppStatus>
              This device uses per-device keys and does not store your recovery
              phrase. Keep your recovery phrase backed up off-device, or use the
              Recovery tab to recover with a phrase.
            </MiniAppStatus>
          ) : (
            <RecoveryKeyBackupControls
              disclosure={disclosure}
              seedPhrase={seedPhrase}
            />
          )
        ) : restore.twoFactorPrompt ? (
          <div>
            <TwoFactorSignInForm
              authenticate={restore.submitTwoFactor}
              authenticating={restore.busy === "restore"}
            />
            <button
              className="button button--secondary"
              disabled={restore.busy === "restore"}
              onClick={() => {
                setError(null);
                restore.clearPendingTwoFactor();
              }}
              type="button"
            >
              Cancel
            </button>
          </div>
        ) : (
          <RecoveryKeyRestoreForm
            key={signingFingerprint ?? "no-identity"}
            busy={restore.busy}
            canRestore={restore.canRestore && !locked}
            identityTransitionInFlight={
              restore.identityTransitionInFlight || locked
            }
            localKeyringLocked={localKeyringLock.isLocked}
            onRestore={restore.restoreRecoveryKey}
            restorePassphrase={restore.restorePassphrase}
            setRestorePassphrase={restore.setRestorePassphrase}
          />
        )}
      </MiniAppTabPanel>
    </MiniAppSection>
  );
}
