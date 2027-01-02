import { useEffect, useMemo, useRef, useState } from "react";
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
import { type DemoSeed, useDemoSeedLoop } from "./demoPeerSeedLoop";
import { demoPersonalOrganization } from "./demoPersonalOrganization";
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

const ROSTER_SEED_MESSAGES = {
  gaveUp: "Demo peer bootstrap: gave up seeding the peer roster entry",
  stopped:
    "Demo peer bootstrap: stopped roster seeding after an identity integrity failure.",
};

// Headless seeder: once this pane is authenticated with its personal org and the
// peer's identity link is verified, adds the peer to the pane's own member group so the
// peer appears on the pane's roster and gives the peer's roster entry a friendly
// nickname ("Peer 2"). Retries a bounded number of times while the preconditions
// (directory, member list, peer key, roster sync) settle. Idempotent by
// construction: each attempt re-checks state and settles once the peer is on
// the roster with a profile document.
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
  const peerNickname = peerPaneLabel(side);
  const organizationId = runtime.auth.organizationId;
  const canSeedRoster = shouldAttemptRosterSeed({
    ...demoPersonalOrganization(runtime),
    isAuthenticated: runtime.auth.isAuthenticated,
    peerUserId,
  });

  const seed = useMemo<DemoSeed | null>(
    () =>
      enabled && canSeedRoster && peerUserId && organizationId
        ? {
            attempt: (isCurrent) =>
              attemptPeerRosterSeed(
                orgManagerActions,
                peerUserId,
                peerNickname,
                { log, logError },
                isCurrent,
              ),
            onSettled: () => onSettled({ organizationId, peerUserId }),
            scope: `${organizationId}:${peerUserId}`,
          }
        : null,
    [
      canSeedRoster,
      enabled,
      log,
      logError,
      onSettled,
      organizationId,
      orgManagerActions,
      peerNickname,
      peerUserId,
    ],
  );
  useDemoSeedLoop(seed, ROSTER_SEED_MESSAGES);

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
