import type { SQLiteWorkerClient } from "@tearleads/client-sdk/sqlite";

export interface ActiveCapacitorNativeSqliteSlot {
  readonly client: SQLiteWorkerClient;
  readonly closeBestEffort: () => Promise<void>;
  readonly id: string;
}

export type CapacitorNativeSqliteRuntimeState =
  | {
      readonly active: ActiveCapacitorNativeSqliteSlot;
      readonly status: "active";
    }
  | {
      readonly lastClient: SQLiteWorkerClient;
      readonly lastId: string;
      readonly status: "closed";
    };

export type CapacitorNativeSqliteRuntimeEvent =
  | {
      readonly next: ActiveCapacitorNativeSqliteSlot;
      readonly type: "renew";
    }
  | {
      readonly type: "close";
    }
  | {
      readonly type: "delete";
    };

export type CapacitorNativeSqliteRuntimeEffect =
  | { readonly type: "none" }
  | {
      readonly slot: ActiveCapacitorNativeSqliteSlot;
      readonly type: "retire";
    }
  | {
      readonly slot: ActiveCapacitorNativeSqliteSlot;
      readonly type: "deleteAndRetire";
    };

export interface CapacitorNativeSqliteRuntimeTransition {
  readonly effect: CapacitorNativeSqliteRuntimeEffect;
  readonly nextState: CapacitorNativeSqliteRuntimeState;
}

export function transitionCapacitorNativeSqliteRuntimeState(
  state: CapacitorNativeSqliteRuntimeState,
  event: CapacitorNativeSqliteRuntimeEvent,
): CapacitorNativeSqliteRuntimeTransition {
  if (state.status === "closed") {
    return { effect: { type: "none" }, nextState: state };
  }

  switch (event.type) {
    case "renew":
      return {
        effect: { slot: state.active, type: "retire" },
        nextState: { active: event.next, status: "active" },
      };
    case "close":
      return {
        effect: { slot: state.active, type: "retire" },
        nextState: {
          lastClient: state.active.client,
          lastId: state.active.id,
          status: "closed",
        },
      };
    case "delete":
      return {
        effect: { slot: state.active, type: "deleteAndRetire" },
        nextState: {
          lastClient: state.active.client,
          lastId: state.active.id,
          status: "closed",
        },
      };
  }
}
