import type { EngineClient } from "@tearleads/client-sdk";
import {
  type GroupKeyRefusal,
  getGroupKeyRefusals,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useState } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import {
  describeGroupKeyRefusalsByIds,
  type GroupKeyRefusalNotice,
  loadGroupKeyRefusalNotices,
} from "./groupKeyRefusalNotices";

const NO_REFUSALS: ReadonlyArray<GroupKeyRefusal> = [];
const NO_NOTICES: ReadonlyArray<GroupKeyRefusalNotice> = [];
const NO_SOURCE: ReturnType<typeof getGroupKeyRefusals> = {
  getSnapshot: () => NO_REFUSALS,
  subscribe: () => () => undefined,
};

/** Follows `source` and names its groups and members. */
export function useNamedGroupKeyRefusals(input: {
  readonly client: EngineClient | null;
  readonly logError: (message: string, error: unknown) => void;
  readonly source: ReturnType<typeof getGroupKeyRefusals>;
  readonly userId: string | null;
}): ReadonlyArray<GroupKeyRefusalNotice> {
  const { client, logError, source, userId } = input;
  const refusals = useTearleadsExternalStoreSnapshot(source);
  // Notices belong to the refusals, client, and user that they were named for.
  const [named, setNamed] = useState<{
    readonly client: EngineClient | null;
    readonly notices: ReadonlyArray<GroupKeyRefusalNotice>;
    readonly refusals: ReadonlyArray<GroupKeyRefusal>;
    readonly userId: string | null;
  }>({ client, notices: NO_NOTICES, refusals, userId });

  useEffect(() => {
    if (!client || refusals.length === 0) return;
    let latest = 0;
    let active = true;
    const load = async () => {
      const current = ++latest;
      const notices = await loadGroupKeyRefusalNotices({
        client,
        refusals,
        userId,
      }).catch((error: unknown) => {
        if (active && current === latest) {
          logError("Failed to name the groups that keep an old key", error);
        }
        return describeGroupKeyRefusalsByIds(refusals);
      });
      if (active && current === latest) {
        setNamed({ client, notices, refusals, userId });
      }
    };
    // Member names arrive with contacts; group and organization names arrive with org-manager.
    const unsubContacts = client.subscribe("contacts", () => void load());
    const unsubOrg = client.subscribe("org-manager", () => void load());
    void load();
    return () => {
      active = false;
      unsubContacts();
      unsubOrg();
    };
  }, [client, logError, refusals, userId]);

  if (!client || refusals.length === 0) return NO_NOTICES;
  if (named.client !== client || named.userId !== userId) return NO_NOTICES;
  if (named.refusals === refusals) return named.notices;
  // Keep already-named notices for refusals that are still active while the
  // updated list is naming, so transient empty frames do not clear dismissals.
  const activeIds = new Set(
    describeGroupKeyRefusalsByIds(refusals).map(({ id }) => id),
  );
  return named.notices.filter(({ id }) => activeIds.has(id));
}

/** The groups of the user's organizations whose key could not be renewed. */
export function useGroupKeyRefusalNotices(): ReadonlyArray<GroupKeyRefusalNotice> {
  const client = useIdentityEngineClient();
  const { logError } = useTearleads();
  const { auth } = useTearleadsRuntime();
  const userId = auth.isAuthenticated ? (auth.userId ?? null) : null;
  return useNamedGroupKeyRefusals({
    client,
    logError,
    source: client ? getGroupKeyRefusals(client) : NO_SOURCE,
    userId,
  });
}
