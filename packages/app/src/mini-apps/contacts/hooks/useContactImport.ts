import type { UserIdentities } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { useLog } from "../../../providers/logging/LogProvider";
import type { useContacts } from "../../../stores/contacts/ContactsProvider";
import { useMiniAppMessage } from "../../shared/bus/bus";

// Roster messages import only users whose identity a verified identity link (or
// this device's own keys) established. A pin observed on first sight is not
// enough, and directory rows grant no trust: anyone else needs the link form.
export function useImportContactByUserId(input: {
  identityScope: string;
  importVerifiedUser: ReturnType<typeof useContacts>["importVerifiedUser"];
  resolveVerified: UserIdentities["resolveVerified"];
  onUnverifiedIdentity: () => void;
  isImportReady: boolean;
  isSubmittingRef: { current: boolean };
  logError: ReturnType<typeof useLog>["logError"];
  setIsSubmitting: Dispatch<SetStateAction<boolean>>;
  setSelectedContactId: (contactId: string) => void;
}) {
  const {
    identityScope,
    importVerifiedUser,
    resolveVerified,
    onUnverifiedIdentity,
    isImportReady,
    isSubmittingRef,
    logError,
    setIsSubmitting,
    setSelectedContactId,
  } = input;
  const live = useRef<typeof input | null>(input);
  useEffect(() => {
    live.current = input;
    return () => {
      live.current = null;
    };
  });

  return useCallback(
    async (userId: string): Promise<string | null> => {
      const trimmedUserId = userId.trim();
      if (
        !isImportReady ||
        isSubmittingRef.current ||
        trimmedUserId.length === 0
      ) {
        return null;
      }

      isSubmittingRef.current = true;
      setIsSubmitting(true);
      try {
        const verified = await resolveVerified(trimmedUserId);
        if (
          live.current?.identityScope !== identityScope ||
          live.current.importVerifiedUser !== importVerifiedUser ||
          !live.current.isImportReady
        )
          return null;
        if (!verified) {
          onUnverifiedIdentity();
          return null;
        }
        const contactId = await importVerifiedUser(trimmedUserId);
        if (contactId) {
          setSelectedContactId(contactId);
        }
        return contactId;
      } catch (error: unknown) {
        logError("Contacts: failed to import contact.", error);
        return null;
      } finally {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [
      importVerifiedUser,
      identityScope,
      resolveVerified,
      onUnverifiedIdentity,
      isImportReady,
      isSubmittingRef,
      logError,
      setIsSubmitting,
      setSelectedContactId,
    ],
  );
}

// The org-manager "Import Into Contacts" action imports immediately: create the
// contact and select it rather than opening the import dialog. Contacts may
// still be initializing when the message lands (it was just opened), so queue
// the user ids and drain them once the store is ready to write. A queue (rather
// than a single slot) preserves every request when several arrive in quick
// succession — before the store is ready, or while an import is in flight.
//
// `isSubmitting` is the store's shared in-flight flag (any create or import,
// manual or message-driven). Gating on it means a background import never runs
// while a manual dialog import holds the shared submit latch — which would make
// the import core no-op and silently drop the queued request.
export function useImportContactMessage(input: {
  importContactByUserId: (userId: string) => Promise<string | null>;
  isImportReady: boolean;
  isSubmitting: boolean;
}) {
  const { importContactByUserId, isImportReady, isSubmitting } = input;
  const [pendingImportUserIds, setPendingImportUserIds] = useState<string[]>(
    [],
  );
  // The queue snapshot we last dispatched from. Comparing by reference is the
  // guard against dispatching the same head twice: a re-run of this effect on
  // the same commit (StrictMode's double invoke, a concurrent render) sees the
  // same array, while every genuine re-render carries a fresh array from the
  // dequeue below and so proceeds. This needs no async reset, so nothing can
  // stall the queue by racing a microtask — including consecutive duplicate ids.
  const dispatchedQueueRef = useRef<readonly string[] | null>(null);

  useMiniAppMessage(
    "contacts",
    useCallback((message) => {
      if (message.type === "import-contact") {
        setPendingImportUserIds((previous) => [...previous, message.userId]);
      }
    }, []),
  );

  useEffect(() => {
    const userIdToImport = pendingImportUserIds[0];
    if (
      userIdToImport === undefined ||
      !isImportReady ||
      isSubmitting ||
      dispatchedQueueRef.current === pendingImportUserIds
    ) {
      return;
    }

    dispatchedQueueRef.current = pendingImportUserIds;
    setPendingImportUserIds((previous) => previous.slice(1));
    void importContactByUserId(userIdToImport);
  }, [
    importContactByUserId,
    isImportReady,
    isSubmitting,
    pendingImportUserIds,
  ]);
}
