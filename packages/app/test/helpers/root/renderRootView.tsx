import { spyOn } from "bun:test";
import type { RootRequestOutcome, Tearleads } from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { act, type RenderResult, render } from "@testing-library/react";
import type { ReactElement } from "react";
import * as UseRootAdminClient from "../../../src/providers/engine/useRootAdminClient";
import type { RestoreList } from "../undoAfterEach";

type RefreshItem = ReturnType<typeof useWindowRefreshMenuItemValue>;

/** A request that a view sent, for the test to answer. */
interface SentRequest {
  readonly answer: (outcome: RootRequestOutcome<unknown>) => Promise<void>;
  readonly args: ReadonlyArray<unknown>;
}

/**
 * Renders one Root view outside the console. The test answers each request to
 * the admin client itself, and reads the Refresh that the view registers.
 */
export function renderRootView(
  restores: RestoreList,
  element: ReactElement,
  methods: ReadonlyArray<keyof Tearleads["root"]>,
) {
  const sent: SentRequest[] = [];
  const request = (...args: ReadonlyArray<unknown>) => {
    const answer = Promise.withResolvers<RootRequestOutcome<unknown>>();
    sent.push({
      answer: (outcome) => act(async () => answer.resolve(outcome)),
      args,
    });
    return answer.promise;
  };
  const root = Object.fromEntries(methods.map((method) => [method, request]));
  restores.push(
    spyOn(UseRootAdminClient, "useRootAdminClient").mockReturnValue(
      root as unknown as Tearleads["root"],
    ),
  );
  const refreshItem: { current: RefreshItem } = { current: null };
  function RefreshProbe() {
    refreshItem.current = useWindowRefreshMenuItemValue();
    return null;
  }
  const view: RenderResult = render(
    <WindowMenuProvider>
      <RefreshProbe />
      {element}
    </WindowMenuProvider>,
  );
  return {
    /** Uses the Refresh that the view has to have registered. */
    refresh: () => {
      const { current } = refreshItem;
      if (!current) throw new Error("The view registered no Refresh.");
      return act(async () => current.onClick());
    },
    /** Whether Refresh shows that the view loads, and can't be used meanwhile. */
    refreshState: () => {
      const { disabled, refreshing } = refreshItem.current ?? {};
      return { disabled, refreshing };
    },
    sent,
    /** The request numbered `index`, which has to have been sent. */
    sentAt: (index: number): SentRequest => {
      const found = sent[index];
      if (!found) throw new Error(`Only ${sent.length} requests were sent.`);
      return found;
    },
    view,
  };
}

export const rootFailure = {
  message: "The server is resting",
  ok: false,
  status: null,
} as const satisfies RootRequestOutcome<never>;
