import { useEffect, useRef, useState } from "react";
import { useCryptoSession } from "../providers/crypto/CryptoSessionProvider";
import { useLog } from "../providers/logging/LogProvider";
import { useTearleadsRuntime } from "../providers/sdk/TearleadsProvider";
import { peerPaneLabel, usePaneSide } from "../shell/pane/dual-pane";
import {
  ContactsProvider,
  useContacts,
} from "../stores/contacts/ContactsProvider";
import {
  OrgManagerProvider,
  useOrgManagerActions,
} from "../stores/org-manager/OrgManagerProvider";
import {
  DemoPeerRootShareSeeder,
  type DemoPeerSettledScope,
} from "./DemoPeerRootShareSeeder";
import {
  attemptPeerRosterSeed,
  shouldAttemptRosterSeed,
} from "./demoPeerRosterSeed";
import {
  type DemoPeerSeedAction,
  demoPeerSeedActionKey,
  isSupersededByPendingImport,
  planDemoPeerSeed,
} from "./demoPeerSeed";
import { useVerifiedPeerUserId } from "./useVerifiedPeerUserId";

async function runDemoPeerSeedAction(
  action: DemoPeerSeedAction,
  contacts: Pick<
    ReturnType<typeof useContacts>,
    "importVerifiedUser" | "updateContact"
  >,
): Promise<void> {
  if (action.kind === "set-nickname") {
    await contacts.updateContact(action.contactId, {
      nickname: action.nickname,
    });
    return;
  }

  const contactId = await contacts.importVerifiedUser(action.userId);
  if (contactId) {
    await contacts.updateContact(contactId, { nickname: action.nickname });
  }
}

// Headless seeder: watches the shared contacts store and issues the friendly
// demo writes (self nickname + peer import) the moment their preconditions are
// met. Idempotent by construction — planDemoPeerSeed re-plans to nothing once
// each write lands — with an in-flight guard so a write is never issued twice
// while its earlier attempt is still resolving.
function DemoPeerContactSeeder({
  enabled,
  peerUserId,
}: {
  readonly enabled: boolean;
  readonly peerUserId: string | null;
}): null {
  const side = usePaneSide();
  const { isAuthenticated } = useCryptoSession();
  const { canWrite, entries, importVerifiedUser, ready, updateContact } =
    useContacts();
  const { logError } = useLog();
  const pendingActionsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const actions = planDemoPeerSeed({
      canWrite,
      entries,
      isAuthenticated,
      peerUserId,
      ready,
      side,
    });
    for (const action of actions) {
      const key = demoPeerSeedActionKey(action);
      if (
        pendingActionsRef.current.has(key) ||
        isSupersededByPendingImport(action, entries, pendingActionsRef.current)
      ) {
        continue;
      }

      pendingActionsRef.current.add(key);
      void runDemoPeerSeedAction(action, { importVerifiedUser, updateContact })
        .catch((error: unknown) => {
          logError("Demo peer bootstrap: failed to seed contact.", error);
        })
        .finally(() => {
          pendingActionsRef.current.delete(key);
        });
    }
  }, [
    canWrite,
    enabled,
    entries,
    importVerifiedUser,
    isAuthenticated,
    logError,
    peerUserId,
    ready,
    side,
    updateContact,
  ]);

  return null;
}

// How many times to re-attempt the roster seed, and how long to wait between
// attempts. The peer's verified identity can arrive before the roster
// projection reflects the member-group write; a bounded retry closes that gap
// without polling forever.
const ROSTER_SEED_MAX_ATTEMPTS = 10;
const ROSTER_SEED_RETRY_MS = 2000;

function canSeedPersonalOrgRoster(
  runtime: ReturnType<typeof useTearleadsRuntime>,
  peerUserId: string | null,
): boolean {
  const isPersonalOrganization = Boolean(
    runtime.auth.organizationId &&
      runtime.auth.organizationId === runtime.auth.defaultOrganizationId,
  );
  const canWrite = Boolean(
    runtime.auth.organizationId &&
      runtime.auth.userId &&
      runtime.crypto.signingFingerprint &&
      runtime.crypto.signingKeyPair &&
      runtime.crypto.encapsulationKeyPair,
  );
  return shouldAttemptRosterSeed({
    canWrite,
    isAuthenticated: runtime.auth.isAuthenticated,
    isPersonalOrganization,
    peerUserId,
  });
}

// Headless seeder: once this pane is authenticated with its personal org and the
// peer's identity link is verified, adds the peer to the pane's own member group so the
// peer appears on the pane's roster and gives the peer's roster entry a friendly
// nickname ("Peer 2"). Retries a bounded number of times while the preconditions
// (directory, member list, peer key, roster sync) settle. Idempotent by
// construction — each attempt re-checks state and settles once the peer is on
// the roster with a profile document — and the `active` flag cancels a
// superseded effect run so only the latest retry loop stays live.
function DemoPeerRosterSeeder({
  enabled,
  onSettled,
  peerUserId,
}: {
  readonly enabled: boolean;
  readonly onSettled: (scope: DemoPeerSettledScope) => void;
  readonly peerUserId: string | null;
}): null {
  const side = usePaneSide();
  const runtime = useTearleadsRuntime();
  const orgManagerActions = useOrgManagerActions();
  const { log, logError } = useLog();
  // Holds the (org, peer) scope whose roster seed has settled, so a changed
  // peer or personal org is treated as unsettled and re-seeded rather than
  // skipped.
  const settledScopeRef = useRef<string | null>(null);
  const peerNickname = peerPaneLabel(side);

  const canSeedRoster = canSeedPersonalOrgRoster(runtime, peerUserId);
  const organizationId = runtime.auth.organizationId;

  useEffect(() => {
    if (!enabled || !canSeedRoster || !peerUserId || !organizationId) {
      return;
    }
    const targetOrganizationId = organizationId;
    const targetPeerUserId = peerUserId;
    const targetScopeKey = `${targetOrganizationId}:${targetPeerUserId}`;
    if (settledScopeRef.current === targetScopeKey) {
      return;
    }

    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const stopAfterIdentityIntegrityFailure = (error: unknown): void => {
      active = false;
      logError(
        "Demo peer bootstrap: stopped roster seeding after an identity integrity failure.",
        error,
      );
    };
    const startAttempt = (): void => {
      void attempt().catch(stopAfterIdentityIntegrityFailure);
    };
    const retryOrGiveUp = (spendsAttempt: boolean): void => {
      if (spendsAttempt) attempts += 1;
      if (attempts < ROSTER_SEED_MAX_ATTEMPTS) {
        retryTimer = setTimeout(startAttempt, ROSTER_SEED_RETRY_MS);
      } else {
        logError(
          `Demo peer bootstrap: gave up seeding the peer roster entry after ${ROSTER_SEED_MAX_ATTEMPTS} attempts.`,
        );
      }
    };
    async function attempt(): Promise<void> {
      if (!active || settledScopeRef.current === targetScopeKey) {
        return;
      }

      const outcome = await attemptPeerRosterSeed(
        orgManagerActions,
        targetPeerUserId,
        peerNickname,
        { log, logError },
        () => active,
      );
      if (!active) {
        return;
      }
      if (outcome === "settled") {
        settledScopeRef.current = targetScopeKey;
        onSettled({
          organizationId: targetOrganizationId,
          peerUserId: targetPeerUserId,
        });
        return;
      }
      // Another tab's transaction is not this seed's failure (#3360).
      retryOrGiveUp(outcome !== "busy");
    }

    startAttempt();
    return () => {
      active = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
    };
  }, [
    canSeedRoster,
    enabled,
    log,
    logError,
    onSettled,
    organizationId,
    orgManagerActions,
    peerNickname,
    peerUserId,
  ]);

  return null;
}

/**
 * Demo-only friendly peer bootstrap. Mounted (gated on the
 * {@link AppHostFeatureFlags.seedPeerIdentities} host flag) inside each pane's
 * runtime so it can auto-import the opposite pane's peer contact, name the self
 * contact after the pane's peer label, add the peer to the pane's own
 * organization roster with a friendly nickname, and grant Peer 2 read-only
 * access to Peer 1's personal root container. Each seeder provides its own
 * store context (ContactsProvider / OrgManagerProvider) so the seeding runs
 * whether or not the user ever opens the corresponding mini-app.
 */
export function DemoPeerBootstrap({
  enabled = true,
}: {
  readonly enabled?: boolean | undefined;
}) {
  // The peer is admitted only through its verified identity link.
  const peerUserId = useVerifiedPeerUserId(enabled);
  const [rosterSettledScope, setRosterSettledScope] =
    useState<DemoPeerSettledScope | null>(null);
  return (
    <>
      <ContactsProvider>
        <DemoPeerContactSeeder enabled={enabled} peerUserId={peerUserId} />
      </ContactsProvider>
      <OrgManagerProvider>
        <DemoPeerRosterSeeder
          enabled={enabled}
          onSettled={setRosterSettledScope}
          peerUserId={peerUserId}
        />
      </OrgManagerProvider>
      <DemoPeerRootShareSeeder
        enabled={enabled}
        peerUserId={peerUserId}
        rosterSettledScope={rosterSettledScope}
      />
    </>
  );
}
