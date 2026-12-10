import type { SQLiteWorkerClient } from "@tearleads/client-sdk/sqlite";

export interface ActiveNativeSqliteClientSlot {
  readonly client: SQLiteWorkerClient;
  readonly closeBestEffort: (keepalive: boolean) => Promise<void>;
  readonly id: string;
}

export type NativeSqliteRuntimeState =
  | {
      readonly active: ActiveNativeSqliteClientSlot;
      readonly status: "active";
    }
  | {
      readonly lastClient: SQLiteWorkerClient;
      readonly lastId: string;
      readonly status: "closed";
    };

export type NativeSqliteRuntimeEvent =
  | {
      readonly next: ActiveNativeSqliteClientSlot;
      readonly type: "renew";
    }
  | {
      readonly keepalive: boolean;
      readonly type: "close";
    }
  | {
      readonly type: "delete";
    };

export type NativeSqliteRuntimeEffect =
  | { readonly type: "none" }
  | {
      readonly keepalive: boolean;
      readonly slot: ActiveNativeSqliteClientSlot;
      readonly type: "retire";
    }
  | {
      readonly slot: ActiveNativeSqliteClientSlot;
      readonly type: "deleteAndRetire";
    };

export interface NativeSqliteRuntimeTransition {
  readonly effect: NativeSqliteRuntimeEffect;
  readonly nextState: NativeSqliteRuntimeState;
}

export function transitionNativeSqliteRuntimeState(
  state: NativeSqliteRuntimeState,
  event: NativeSqliteRuntimeEvent,
): NativeSqliteRuntimeTransition {
  if (state.status === "closed") {
    return { effect: { type: "none" }, nextState: state };
  }

  switch (event.type) {
    case "renew":
      return {
        effect: { keepalive: false, slot: state.active, type: "retire" },
        nextState: { active: event.next, status: "active" },
      };
    case "close":
      return {
        effect: {
          keepalive: event.keepalive,
          slot: state.active,
          type: "retire",
        },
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
