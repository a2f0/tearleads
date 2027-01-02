import { expect, mock, spyOn } from "bun:test";
import type {
  PurchasesCapability,
  SyncPurchaseResult,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import type { BillingActions } from "../../../src/mini-apps/org-manager/hooks/useBillingActions";
import * as LogProvider from "../../../src/providers/logging/LogProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import {
  createPurchases,
  OPTION,
  renderBillingActions,
} from "../billing/billingActionsTestKit";
import {
  type BillingAnswers,
  stubBillingEngine,
} from "../billing/billingEngine";

export interface BillingSpyScope {
  readonly restore: () => void;
  readonly stubLog: () => [string | Error, unknown][];
  readonly stubBilling: (
    answers: BillingAnswers,
    online?: boolean,
  ) => [string | Error, unknown][];
}

export function createBillingSpyScope(): BillingSpyScope {
  const spies: { mockRestore: () => void }[] = [];

  const stubLog = (): [string | Error, unknown][] => {
    const logged: [string | Error, unknown][] = [];
    spies.push(
      spyOn(LogProvider, "useLog").mockReturnValue({
        log: () => undefined,
        logError: (message, cause) => {
          logged.push([message, cause]);
        },
      }),
    );
    return logged;
  };

  return {
    restore() {
      cleanup();
      while (spies.length > 0) {
        spies.pop()?.mockRestore();
      }
    },
    stubLog,
    stubBilling(answers, online = true) {
      spies.push(
        stubBillingEngine(answers),
        spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
          network: { online },
        } as never),
      );
      return stubLog();
    },
  };
}

export interface PresentedPurchaseFlow {
  readonly purchaseSync: ReturnType<typeof mock>;
  readonly resolvers: Array<(value: SyncPurchaseResult) => void>;
  readonly result: {
    readonly current: BillingActions & {
      readonly logEntries: ReadonlyArray<{
        readonly level: "error" | "info";
        readonly message: string;
      }>;
    };
  };
}

export async function startPresentedPurchaseAndSwitchUser(): Promise<PresentedPurchaseFlow> {
  const resolvers: Array<(value: SyncPurchaseResult) => void> = [];
  const purchaseSync = mock((input: { onProviderPresented?: () => void }) => {
    input.onProviderPresented?.();
    return new Promise<SyncPurchaseResult>((resolve) => {
      resolvers.push(resolve);
    });
  });
  const purchases: PurchasesCapability = {
    ...createPurchases({ syncEntitlementActive: true }),
    purchaseSync,
  };
  const rendered = renderBillingActions({ purchases });
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([OPTION]),
  );
  act(() => rendered.result.current.subscribe(OPTION));
  await waitFor(() => expect(purchaseSync).toHaveBeenCalledTimes(1));
  rendered.rerender({
    billingIsActive: false,
    organizationId: "org-1",
    userId: "user-2",
  });
  return { purchaseSync, resolvers, result: rendered.result };
}
