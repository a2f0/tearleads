import {
  useMiniAppRouteSegments,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DocumentRowNavigation } from "../../../document-types/shared/DocumentRowPlace";
import { chromeOwnsRouteBackedDetailBack } from "../../../navigation/routeBackedDetailBack";
import { CONTACTS_LABELS } from "../labels";
import {
  type ContactsRouteSnapshot,
  createContactsSelectionRouteSnapshot,
  DEFAULT_CONTACTS_ROUTE_SNAPSHOT,
  formatContactsRouteSegments,
  parseContactsRouteSegments,
} from "../routes";

/** The selected contact's open address, which the contact's route names. */
function useContactAddressNavigation(
  { addressId, selectedContactId }: ContactsRouteSnapshot,
  setRouteSnapshot: (
    snapshot: ContactsRouteSnapshot,
    options?: { replace?: boolean | undefined },
  ) => void,
): DocumentRowNavigation {
  const { canGoBack } = useMiniAppRouteSegments("contacts");
  const backLabel = chromeOwnsRouteBackedDetailBack({
    historyCanGoBack: canGoBack,
  })
    ? CONTACTS_LABELS.backToContactAction
    : null;
  return useMemo(() => {
    const contact = { route: "selection", selectedContactId } as const;
    return {
      backLabel,
      // Replaced, so that Back does not then lead into the address again.
      closeRow: () => setRouteSnapshot(contact, { replace: true }),
      openRow: (rowId) => setRouteSnapshot({ ...contact, addressId: rowId }),
      openRowId: addressId ?? null,
    };
  }, [addressId, backLabel, selectedContactId, setRouteSnapshot]);
}

export function useContactsRouteState(compactRoutedMode: boolean) {
  const [localRoute, setLocalRoute] = useState<ContactsRouteSnapshot>(
    DEFAULT_CONTACTS_ROUTE_SNAPSHOT,
  );
  const { route: routeSnapshot, setRoute: setMiniAppRoute } =
    useMiniAppRouteState({
      appId: "contacts",
      formatRouteSegments: formatContactsRouteSegments,
      localRoute,
      parseRouteSegments: parseContactsRouteSegments,
      setLocalRoute,
    });
  // Set when this window asks for a route, before that route commits. An
  // effect still holding an earlier render's route reads it so it cannot
  // override a choice made after that render, such as a contact clicked while
  // the list was settling.
  const routeRequestedRef = useRef(false);
  const setRouteSnapshot = useCallback(
    (...args: Parameters<typeof setMiniAppRoute>) => {
      routeRequestedRef.current = true;
      setMiniAppRoute(...args);
    },
    [setMiniAppRoute],
  );
  const addressNavigation = useContactAddressNavigation(
    routeSnapshot,
    setRouteSnapshot,
  );
  const hasRequestedRoute = useCallback(() => routeRequestedRef.current, []);
  const showSelectionRoute = useCallback(
    (options: { replace?: boolean | undefined } = {}) =>
      setRouteSnapshot(
        createContactsSelectionRouteSnapshot(
          compactRoutedMode,
          routeSnapshot.selectedContactId,
        ),
        options,
      ),
    [compactRoutedMode, routeSnapshot.selectedContactId, setRouteSnapshot],
  );
  const openNewContactRoute = useCallback(
    () => setRouteSnapshot({ route: "new-contact", selectedContactId: null }),
    [setRouteSnapshot],
  );
  const openImportContactRoute = useCallback(
    () =>
      setRouteSnapshot({ route: "import-contact", selectedContactId: null }),
    [setRouteSnapshot],
  );
  const selectContactRoute = useCallback(
    (contactId: string, options: { replace?: boolean | undefined } = {}) =>
      setRouteSnapshot(
        { route: "selection", selectedContactId: contactId },
        options,
      ),
    [setRouteSnapshot],
  );
  // The live route, for callbacks that resolve after a later render. Creating
  // and importing both await storage, and the File menu keeps both draft
  // actions reachable throughout, so the user can route away — to a contact or
  // to the other draft form — before the write lands.
  const currentRouteRef = useRef(routeSnapshot.route);
  useEffect(() => {
    currentRouteRef.current = routeSnapshot.route;
  }, [routeSnapshot.route]);
  // Lands on a contact that was just created or imported. new-contact and
  // import-contact are transient draft routes, so replace them instead of
  // pushing: navigating back from the saved contact should return to wherever
  // the draft was started from, not re-open the blank form. A message-driven
  // import (org-manager's "Import Into Contacts") arrives on the selection
  // route, which has nothing transient to prune and still pushes.
  //
  // Only the draft entry that started this save may be pruned, so replace only
  // while that same entry is still current. A save that lands after the user
  // moved on pushes instead — replacing then would delete whatever they moved
  // to and leave the draft in history regardless.
  const initiatingRoute = routeSnapshot.route;
  const selectCreatedContactRoute = useCallback(
    (contactId: string) =>
      selectContactRoute(contactId, {
        replace:
          initiatingRoute !== "selection" &&
          currentRouteRef.current === initiatingRoute,
      }),
    [initiatingRoute, selectContactRoute],
  );

  return {
    addressNavigation,
    hasRequestedRoute,
    identityLinkToken: routeSnapshot.identityLinkToken,
    openImportContactRoute,
    openNewContactRoute,
    route: routeSnapshot.route,
    selectContactRoute,
    selectCreatedContactRoute,
    selectedContactId: routeSnapshot.selectedContactId,
    showSelectionRoute,
  };
}
