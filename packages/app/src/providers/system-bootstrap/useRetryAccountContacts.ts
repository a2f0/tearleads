import { type Dispatch, type SetStateAction, useEffect } from "react";
import { ACCOUNT_LISTING_RETRY_MS } from "./systemContainerBootstrap";

/**
 * A signed-in run that ends without Contacts could not learn what the
 * account holds: its listing failed or did not finish. The tree does not
 * change when that happens, so nothing else reruns the question. While
 * `awaitingAccountContacts` holds, this bumps `contactsRetry` after each
 * pause; the provider makes a new run input of the new value.
 */
export function useRetryAccountContacts(
  awaitingAccountContacts: boolean,
  contactsRetry: number,
  setContactsRetry: Dispatch<SetStateAction<number>>,
  pauseMs: number = ACCOUNT_LISTING_RETRY_MS,
): void {
  // contactsRetry is a dependency so that each run arms the next pause.
  useEffect(() => {
    if (!awaitingAccountContacts) return;
    const timer = setTimeout(
      () => setContactsRetry(contactsRetry + 1),
      pauseMs,
    );
    return () => clearTimeout(timer);
  }, [awaitingAccountContacts, contactsRetry, pauseMs, setContactsRetry]);
}
