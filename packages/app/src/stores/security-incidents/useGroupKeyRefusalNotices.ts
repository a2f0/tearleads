import type { EngineClient } from "@tearleads/client-sdk";
import type { GroupKeyRefusal } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useRef, useState } from "react";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  describeGroupKeyRefusalsByIds,
  type GroupKeyRefusalNotice,
  loadGroupKeyRefusalNotices,
} from "./groupKeyRefusalNotices";

const NO_REFUSALS: ReadonlyArray<GroupKeyRefusal> = [];
const NO_NOTICES: ReadonlyArray<GroupKeyRefusalNotice> = [];
const REFUSAL_SLICE_PARAMS = { incidentLimit: 1, intentLimit: 1 } as const;

function refusalsEqual(
  left: ReadonlyArray<GroupKeyRefusal>,
  right: ReadonlyArray<GroupKeyRefusal>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      !a ||
      !b ||
      a.organizationId !== b.organizationId ||
      a.groupId !== b.groupId ||
      a.userId !== b.userId ||
      a.reason !== b.reason
    ) {
      return false;
    }
  }
  return true;
}

/** Keeps the prior array reference while the refusal contents are unchanged. */
function useStableGroupKeyRefusals(
  raw: ReadonlyArray<GroupKeyRefusal>,
): ReadonlyArray<GroupKeyRefusal> {
  const ref = useRef<ReadonlyArray<GroupKeyRefusal>>(NO_REFUSALS);
  if (raw.length === 0) {
    ref.current = NO_REFUSALS;
  } else if (!refusalsEqual(ref.current, raw)) {
    ref.current = raw;
  }
  return ref.current;
}

/** Follows `refusals` and names their groups and members from local projections. */
export function useNamedGroupKeyRefusals(input: {
  readonly client: EngineClient | null;
  readonly logError: (message: string, error: unknown) => void;
  readonly refusals: ReadonlyArray<GroupKeyRefusal>;
  readonly userId: string | null;
}): ReadonlyArray<GroupKeyRefusalNotice> {
  const { client, logError, userId } = input;
  const refusals = useStableGroupKeyRefusals(input.refusals);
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
  const monitorSlice = useOptionalEngineSlice(
    "system-monitor",
    REFUSAL_SLICE_PARAMS,
    { enabled: userId !== null },
  );
  const refusals =
    userId !== null
      ? (monitorSlice?.state?.groupKeyRefusals ?? NO_REFUSALS)
      : NO_REFUSALS;
  return useNamedGroupKeyRefusals({
    client,
    logError,
    refusals,
    userId,
  });
}
