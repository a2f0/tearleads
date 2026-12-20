import type { EngineClient } from "../../engine";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflowMatch";

/** A group of a shared organization whose key a rotation could not renew. */
export interface GroupKeyRefusal {
  readonly groupId: string;
  readonly organizationId: string;
  /** For the log. It names nothing in a way that a user understands. */
  readonly reason: string;
  /** The member whose keys were refused, or null if it is about nobody. */
  readonly userId: string | null;
}

/** The groups that keep an old key, as the last looks of one client found them. */
export interface GroupKeyRefusals {
  getSnapshot(): ReadonlyArray<GroupKeyRefusal>;
  subscribe(listener: () => void): () => void;
}

interface GroupKeyRefusalStore extends GroupKeyRefusals {
  replace(
    organizationId: string,
    refusals: ReadonlyArray<GroupKeyRefusal>,
  ): void;
}

const NO_REFUSALS: ReadonlyArray<GroupKeyRefusal> = [];

function compareRefusals(a: GroupKeyRefusal, b: GroupKeyRefusal): number {
  const keyA = `${a.organizationId}\0${a.groupId}\0${a.userId ?? ""}\0${a.reason}`;
  const keyB = `${b.organizationId}\0${b.groupId}\0${b.userId ?? ""}\0${b.reason}`;
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

function createStore(): GroupKeyRefusalStore {
  const listeners = new Set<() => void>();
  let snapshot = NO_REFUSALS;
  return {
    getSnapshot: () => snapshot,
    replace(organizationId, refusals) {
      const others = snapshot.filter(
        (refusal) => refusal.organizationId !== organizationId,
      );
      const next = [...others, ...refusals].sort(compareRefusals);
      // The engine repeats what it knows whenever it is asked.
      if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
      snapshot = next.length === 0 ? NO_REFUSALS : next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const storesByClient = new WeakMap<EngineClient, GroupKeyRefusalStore>();

function getOrCreateStore(client: EngineClient): GroupKeyRefusalStore {
  const existing = storesByClient.get(client);
  if (existing) return existing;
  const created = createStore();
  storesByClient.set(client, created);
  return created;
}

/** The groups that keep an old key, for whoever tells the user. */
export function getGroupKeyRefusals(client: EngineClient): GroupKeyRefusals {
  return getOrCreateStore(client);
}

/** Replaces what is known about the groups of `organizationId`. */
export function reportGroupKeyRefusals(
  client: EngineClient,
  organizationId: string,
  refusals: ReadonlyArray<GroupKeyRefusal>,
): void {
  getOrCreateStore(client).replace(organizationId, refusals);
}

/** Reads the refusals in the engine's answer to a look at `organizationId`. */
export function readGroupKeyRefusals(
  data: Readonly<Record<string, unknown>>,
  organizationId: string,
): ReadonlyArray<GroupKeyRefusal> {
  const entries = readRecordField(data, "refusals");
  if (!Array.isArray(entries)) return NO_REFUSALS;
  return entries.filter(isPlainRecord).flatMap((entry) => {
    const groupId = readNonEmptyString(readRecordField(entry, "groupId"));
    if (!groupId) return [];
    return {
      groupId,
      organizationId,
      reason: readNonEmptyString(readRecordField(entry, "reason")) ?? "",
      userId: readNonEmptyString(readRecordField(entry, "userId")),
    };
  });
}
