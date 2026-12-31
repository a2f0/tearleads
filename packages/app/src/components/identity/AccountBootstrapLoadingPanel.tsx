import { createContext, useContext } from "react";
import type { AccountBootstrapCopy } from "../../identity/onboarding/accountBootstrapPhase";
import { MiniAppStatePanel } from "../mini-app/MiniAppLayout";
import { AccountBootstrapProgressPanel } from "./AccountBootstrapProgressPanel";

/** The mini-app access gate supplies progress without blocking local content. */
export const AccountBootstrapProgressContext =
  createContext<AccountBootstrapCopy | null>(null);

/** Account progress while a mini-app loads, then its own local loading copy. */
export function AccountBootstrapLoadingPanel({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  const progress = useContext(AccountBootstrapProgressContext);
  return progress ? (
    <AccountBootstrapProgressPanel progress={progress} />
  ) : (
    <MiniAppStatePanel busy description={description} title={title} />
  );
}
